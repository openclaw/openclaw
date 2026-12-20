import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { markAutoFallbackPrimaryProbe } from "../../agents/agent-scope.js";
import { materializeProviderContext } from "../../agents/embedded-agent-runner/run/images.js";
import { resolveAttemptProviderInput } from "../../agents/model-input.js";
import { createModelVisibilityPolicy } from "../../agents/model-visibility-policy.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { buildInboundMediaNoteProjection } from "../../auto-reply/media-note.js";
import {
  createInitialState,
  makeEntry,
} from "../../auto-reply/reply/model-selection.inputs.test-support.js";
import { resolveReplyStoredModelSelection } from "../../auto-reply/reply/stored-model-override.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAttachments } from "../../media-understanding/attachments.normalize.js";
import { selectAttachments } from "../../media-understanding/attachments.select.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { persistInboundImagesForTranscript } from "../chat-attachments.js";
import { prepareOperatorModelPolicyPresentation } from "../operator-model-presentation.js";
import { queuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { expectRpcFailure } from "../rpc-frame.test-support.js";
import { buildGatewaySessionRow } from "../session-utils-row.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import { retainPublishedModelsList } from "./chat-metadata-model-list.js";
import {
  attachmentConfig,
  attachmentParams,
  prepareAttachmentFixture,
} from "./chat-send-attachments.test-support.js";
import { normalizeChatSendRequest } from "./chat-send-request.js";
import { buildModelsListResult } from "./models-list-result.js";
import {
  createModelsListTestContext,
  modelAuthStore,
} from "./models-list-result.openai-routes.test-support.js";
import { prepareSessionModelsList } from "./models-list-session.js";
import { resolveSessionCreateInitialTurn } from "./session-create-initial-turn.js";

it.each(
  [
    undefined,
    "data:;base64,",
    "DATA:;rate=24000;BASE64,  ",
    "data:audio/wav;base64,  ",
    "data:audio/wav;codecs=pcm;base64,",
    "DATA:audio/wav;rate=16000;channels=1;BASE64, ",
  ].flatMap((content) => [false, true].map((sibling) => ({ content, sibling }))),
)(
  "refuses an empty recording instead of sending the rest (sibling: $sibling, content: $content)",
  async ({ sibling, content }) => {
    const params = attachmentParams("missing-recording", "note.txt", "kept", { message: "Listen" });
    const attachments = [
      ...(sibling ? params.attachments : []),
      {
        type: "native-audio",
        mimeType: "audio/wav",
        ...(content === undefined ? {} : { content }),
      },
    ];
    expect(
      resolveSessionCreateInitialTurn({
        message: sibling ? params.message : undefined,
        attachments,
      }),
    ).toBeNull();
    const result = await normalizeChatSendRequest({
      client: null,
      params: { ...params, attachments },
    });
    expectRpcFailure(result, expect.stringMatching(/remove.*record.*again/i));
  },
);

function enabledConfig(...args: Parameters<typeof attachmentConfig>) {
  const cfg = attachmentConfig(...args);
  return {
    ...cfg,
    gateway: { ...cfg.gateway, controlUi: { experimental: { audioRecordings: true } } },
  };
}

const wav = Buffer.from(
  "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
  "hex",
);

it.each(["audio/wav", "", ";rate=24000"])(
  "accepts a nonempty recording data URL in an initial turn (%s)",
  (type) => {
    const content = `data:${type};base64,${wav.toString("base64")}`;
    expect(
      resolveSessionCreateInitialTurn({
        attachments: [{ type: "native-audio", mimeType: "audio/wav", content }],
      }),
    ).toMatchObject({ hasInitialTurn: true, attachments: [{ content }] });
  },
);

it("rejects a new recording before offload when Labs is off", async () => {
  await withOpenClawTestState({ label: "recording-disabled" }, async (state) => {
    const params = attachmentParams("disabled-recording", "clip.wav", wav);
    assert(params.attachments[0]);
    Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
    const loadGatewayModelCatalog = vi.fn(async () => []);
    const { result, respond } = await prepareAttachmentFixture({
      params,
      session: { cfg: attachmentConfig(state) },
      abortCleanup: () => {},
      context: { logGateway: createSubsystemLogger("test/native-audio"), loadGatewayModelCatalog },
    });
    expect(result.ok).toBe(false);
    expect(loadGatewayModelCatalog).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("Settings → Labs") }),
    );
  });
});

function recordingCatalog(audio = true) {
  return {
    models: [
      {
        id: "fixture",
        provider: "fixture",
        name: "fixture",
        input: audio ? ["text" as const, "audio" as const] : ["text" as const],
      },
    ],
  };
}

it.each([
  { enabled: false, recorded: true },
  { enabled: true, recorded: true },
  { enabled: false, recorded: false },
])(
  "checks restored input before dispatch (enabled: $enabled, recorded: $recorded)",
  async ({ enabled, recorded }) => {
    await withOpenClawTestState({ label: "restore-recording" }, async (state) => {
      const params = { ...attachmentParams("recovered-audio", "clip.wav", wav), attachments: [] };
      const message = buildPersistedUserTurnMessage({
        text: params.message,
        media: [
          {
            url: "media://inbound/clip.wav",
            contentType: "audio/wav",
            ...(recorded ? { nativeAudio: true as const } : {}),
          },
        ],
      });
      const { result, respond } = await queuedChatInputAdmission.run(
        {
          requestFingerprint: "restore",
          target: {
            agentId: "main",
            sessionId: "restored",
            sessionKey: params.sessionKey,
            storePath: state.stateDir,
            inputId: "input",
            runId: params.idempotencyKey,
            requestHash: "restore",
            message,
          },
        },
        () =>
          prepareAttachmentFixture({
            params,
            session: { cfg: enabled ? enabledConfig(state) : attachmentConfig(state) },
            context: {
              logGateway: createSubsystemLogger("test/native-audio"),
              getRuntimeConfig: () => enabledConfig(state),
              readPreparedModelsList: async () => recordingCatalog(),
            },
            abortCleanup: () => {},
          }),
      );
      if (recorded && !enabled) {
        expect(result.ok).toBe(false);
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("Settings → Labs") }),
        );
        return;
      }
      assert(result.ok);
      expect(result.value.mediaPathOffloads).toMatchObject([{ url: "media://inbound/clip.wav" }]);
    });
  },
);

it.each([
  { type: "native-audio" },
  { type: "native-audio", prefix: "data:audio/wav;codecs=pcm;base64," },
  { type: "audio" },
  { type: "file" },
])(
  "routes a $type WAV ($prefix) to native input or ordinary file understanding, never both",
  async ({ type, prefix }) => {
    await withOpenClawTestState({ label: "native-chat-audio" }, async (state) => {
      const params = attachmentParams("native-audio", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { mimeType: "audio/wav", type });
      if (prefix) {
        params.attachments[0].content = prefix + params.attachments[0].content;
      }
      const logGateway = createSubsystemLogger("test/native-audio");
      const loadGatewayModelCatalog = vi.fn(async () => [
        {
          provider: "fixture",
          id: "fixture",
          name: "Audio",
          api: "openai-responses" as const,
          input: ["text" as const, "audio" as const],
        },
      ]);
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg: enabledConfig(state, { mode: "off" }) },
        context: {
          logGateway,
          loadGatewayModelCatalog,
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => ({
            models: await loadGatewayModelCatalog(),
          }),
        },
      });
      if (!result.ok) {
        throw new Error("Expected audio admission");
      }
      const { mediaPathOffloads, offloadedRefs, parsedImages } = result.value;
      const selected = selectAttachments({
        capability: "audio",
        attachments: normalizeAttachments(mediaPathOffloads),
      }).selected;
      if (type !== "native-audio") {
        expect(selected).toHaveLength(1);
        expect(loadGatewayModelCatalog).not.toHaveBeenCalled();
        expect(offloadedRefs[0]?.nativeAudio).toBeUndefined();
        return;
      }
      expect(selected).toHaveLength(0);
      expect(result.value.parsedMessage).toBe("");
      const projection = buildInboundMediaNoteProjection({ media: mediaPathOffloads });
      expect(projection.text).toBeUndefined();
      expect(projection.media[0]?.nativeAudio).toBe(true);
      const mixed = buildInboundMediaNoteProjection({
        media: [...mediaPathOffloads, { kind: "document", path: "other.pdf" }],
      });
      expect(mixed.text).toContain("other.pdf");
      expect(mixed.text).not.toContain("clip.wav");
      expect(mixed.mediaIndexes).toEqual([0, 1]);
      const { entries } = await persistInboundImagesForTranscript({
        images: parsedImages,
        offloadedRefs,
        log: logGateway,
        logContext: "audio fixture",
      });
      assert(entries[0]);
      entries[0].fact.audioCaption = "DISPLAY ONLY";
      const saved = buildPersistedUserTurnMessage({
        text: "",
        media: entries.map(({ fact }) => fact),
      });
      expect(JSON.stringify(saved)).not.toContain(wav.toString("base64"));
      expect(JSON.stringify(saved)).toContain("DISPLAY ONLY");
      const context = { messages: [saved], systemPrompt: "system", tools: [] };
      const input = { context, workspaceDir: state.workspaceDir, supportsNativeAudio: true };
      const provider = await materializeProviderContext(input);
      expect(provider.messages[0]?.content).toEqual([
        { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" },
      ]);
      expect(JSON.stringify(provider)).not.toContain("DISPLAY ONLY");
      await expect(
        materializeProviderContext({ ...input, supportsNativeAudio: false }),
      ).rejects.toThrow(/audio input/i);
      const later = await materializeProviderContext({
        ...input,
        context: {
          ...context,
          messages: [saved, { role: "user", content: "again", timestamp: 2 }],
        },
      });
      expect(later.messages[0]).toEqual(provider.messages[0]);
      expect(later.messages[1]?.content).toBe("again");
    });
  },
);

it.each([
  { message: "", reason: "accepts audio input" },
  { message: "/btw What is making this sound?", reason: "main chat" },
])(
  "rejects a recording before dispatch rather than substituting text: $message",
  async ({ message, reason }) => {
    await withOpenClawTestState({ label: "unsupported-chat-audio" }, async (state) => {
      const params = attachmentParams("unsupported-audio", "clip.wav", wav, { message });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: { cfg: enabledConfig(state) },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => recordingCatalog(Boolean(message)),
        },
      });
      expect(result.ok).toBe(false);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: expect.stringContaining(reason) }),
      );
    });
  },
);

const channelEntry = {
  delivery: {
    kind: "external",
    route: { channel: "mattermost" },
    context: { channel: "mattermost" },
    origin: { provider: "mattermost" },
  },
  groupId: "chan-alpha",
  chatType: "channel",
} as const;

it.each([
  { operator: false, legacy: false },
  { operator: false, legacy: false, channel: true },
  { operator: true, legacy: false },
  { operator: false, legacy: true },
])(
  "resolves a stale runtime before preparing the actual Gemini replacement (operator: $operator, legacy: $legacy, channel: $channel)",
  async ({ operator, legacy, channel }) => {
    await withOpenClawTestState({ label: "real-gemini-replacement" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      const provider = "google";
      const id = "gemini-2.5-flash";
      const saved = "gemini-2.0-flash";
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: `google/${id}`,
          modelPolicy: { allow: operator ? [`google/${id}`, `google/${saved}`] : [`google/${id}`] },
        },
      };
      const authority = operator
        ? createTestOperatorAuthority({
            profileId: "restricted",
            scopes: ["operator.write"],
            modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: [`google/${id}`] } }),
          })
        : undefined;
      if (channel) {
        cfg.channels = { modelByChannel: { mattermost: { "chan-alpha": `google/${id}` } } };
      }
      const entry = makeEntry({
        ...(channel ? channelEntry : {}),
        providerOverride: legacy ? "openai" : provider,
        modelOverride: legacy ? "gpt-5.5" : saved,
        modelOverrideSource: legacy ? "auto" : "user",
        agentRuntimeOverride: "codex",
      });
      const context = createModelsListTestContext({
        cfg,
        catalog: [id, saved].map((model) => ({
          provider,
          id: model,
          name: model,
          api: "google-generative-ai" as const,
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          input: ["text" as const, "image" as const],
        })),
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "google:key": { type: "api_key", provider, key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const params = attachmentParams("actual-catalog", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const readScope = {
        agentId: "main",
        sessionKey: params.sessionKey,
        sessionEntry: entry,
        turnModel:
          legacy || channel
            ? await resolveGatewaySessionTurnModelRef({
                cfg,
                sessionKey: params.sessionKey,
                agentId: "main",
                entry,
              })
            : { provider, model: saved },
      };
      if (legacy) {
        expect(readScope.turnModel).toEqual({ provider, model: id, replacedOverride: true });
      }
      const read = await prepareSessionModelsList({
        context,
        client: null,
        authority,
        request: {
          agentId: "main",
          params: { view: "configured", sessionKey: params.sessionKey },
          includeManualSelection: true,
          readScope,
        },
        publicationScope: readScope,
        assertCurrent: () => {},
      });
      const replacement = read(cfg).catalog.models.find((row) => row.id === id);
      expect(replacement?.agentRuntime?.id).toBe("openclaw");
      expect(replacement?.input).toContain("audio");
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: readScope.turnModel },
        admission: { operatorAuthority: authority },
        abortCleanup: () => {},
        context,
      });
      assert(result.ok);
      expect(result.value.mediaPathOffloads[0]?.nativeAudio).toBe(true);
      expect(entry.agentRuntimeOverride).toBe("codex");
    });
  },
);

it.each([
  { id: "gemini-2.5-flash", plan: false, pinKey: false, accepted: true },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: false, accepted: true },
  { id: "gemini-3.5-flash-lite", plan: false, pinKey: false, accepted: false },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: false },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: true, reset: "denied" },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: false, reset: "stale" },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: false, reset: "channel" },
  {
    id: "gemini-3.5-flash-lite",
    plan: true,
    pinKey: true,
    accepted: false,
    reset: "channel-parent",
  },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: true, reset: "matching" },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: false, reset: "degraded" },
  { id: "gemini-3.5-flash-lite", plan: true, pinKey: true, accepted: true, reset: "restored" },
])(
  "checks the selected Gemini account for a retained recording on $id (plan: $plan, pin key: $pinKey, reset: $reset)",
  async ({ id, plan, pinKey, accepted, reset }) => {
    await withOpenClawTestState({ label: "gemini-recording" }, async (state) => {
      const params = attachmentParams("gemini-recording", "clip.wav", wav);
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const cfg = enabledConfig(state, { mode: "off" });
      const model = {
        provider: "google",
        id,
        name: "Gemini",
        api: "google-generative-ai" as const,
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        input: ["text" as const, "image" as const],
      };
      if (id === "gemini-3.5-flash-lite") {
        cfg.models = {
          providers: { google: { api: model.api, baseUrl: model.baseUrl, models: [] } },
        };
      }
      const wildcard = reset === "degraded" || reset === "restored";
      const context = createModelsListTestContext({
        catalogDiagnostics: { authoritative: reset !== "degraded" },
        cfg,
        catalog: [model],
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "google:key": { type: "api_key", provider: "google", key: "fixture" },
          ...(plan
            ? {
                "google:plan": {
                  type: "oauth" as const,
                  provider: "google",
                  access: "fixture",
                  refresh: "fixture",
                  expires: Date.now() + 30 * 60_000,
                },
              }
            : {}),
        }),
      });
      const parentSessionKey = reset === "channel-parent" ? "agent:main:mapped-parent" : undefined;
      const parent = makeEntry({
        providerOverride: "google",
        modelOverride: id,
        modelOverrideSource: "user",
      });
      if (parentSessionKey) {
        await upsertSessionEntryCore({ agentId: "main", sessionKey: parentSessionKey }, parent);
      }
      const channel = reset === "channel" || Boolean(parentSessionKey);
      const configured = channel ? "gemini-2.0-flash" : id;
      if (channel) {
        cfg.channels = { modelByChannel: { mattermost: { "chan-alpha": `google/${id}` } } };
      }
      if (reset) {
        cfg.agents = {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            model: `google/${configured}`,
            modelPolicy: {
              allow:
                reset === "matching"
                  ? ["google/allowed"]
                  : wildcard
                    ? [`google/${id}`, "other/*"]
                    : [`google/${id}`],
            },
          },
        };
      }
      const entry = makeEntry({
        ...(channel ? channelEntry : {}),
        parentSessionKey,
        providerOverride: "google",
        modelOverride: reset && reset !== "matching" ? "gemini-2.0-flash" : id,
        modelOverrideSource: channel || reset === "stale" || reset === "matching" ? "auto" : "user",
        ...(pinKey
          ? { authProfileOverride: "google:key", authProfileOverrideSource: "user" as const }
          : {}),
      });
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        sessionKey: params.sessionKey,
        agentId: "main",
        entry,
      });
      if (channel || reset === "denied" || reset === "matching" || wildcard) {
        const copy = { ...entry };
        const reply = await createInitialState(cfg, "google", configured, {
          model: channel ? id : entry.modelOverride,
          primaryProvider: "google",
          primaryModel: id,
          preparedModelCatalog: {
            entries: [model],
            routeVariants: [model],
            authoritative: reset !== "degraded",
          },
          sessionEntry: copy,
          parentSessionKey,
          sessionStore: {
            [params.sessionKey]: copy,
            ...(parentSessionKey ? { [parentSessionKey]: parent } : {}),
          },
          sessionKey: params.sessionKey,
        });
        if (parentSessionKey) {
          expect(turn?.inherited).toBe(true);
        }
        expect(reply.model).toBe(id);
        expect(copy.authProfileOverride).toBe(
          channel || reset === "degraded" ? "google:key" : undefined,
        );
      }
      if (channel) {
        const scope = {
          agentId: "main",
          sessionKey: params.sessionKey,
          sessionEntry: entry,
          turnModel: turn,
        };
        const read = await prepareSessionModelsList({
          context,
          client: null,
          request: {
            agentId: "main",
            params: { view: "configured", sessionKey: params.sessionKey },
            readScope: scope,
            includeManualSelection: true,
          },
          publicationScope: scope,
          assertCurrent: () => {},
        });
        const picker = read(cfg).catalog;
        expect(picker.accountSelection).toMatchObject({ authProfileId: "google:key" });
        const row = picker.models.find((candidate) => candidate.id === id);
        assert(row);
        expect.soft(row.input ?? []).not.toContain("audio");
      }
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: { cfg, resolvedSessionModel: turn, entry },
        abortCleanup: () => {},
        context: {
          ...context,
          logGateway: createSubsystemLogger("test/native-audio"),
        },
      });
      if (pinKey) {
        expect(entry.authProfileOverride).toBe("google:key");
      }
      if (!accepted) {
        expect(result.ok).toBe(false);
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("accepts audio input") }),
        );
        return;
      }
      expect(respond).not.toHaveBeenCalled();
      assert(result.ok);
      const input = resolveAttemptProviderInput({ ...model, api: "google-interactions" }, cfg);
      const replay = await materializeProviderContext({
        workspaceDir: state.workspaceDir,
        supportsNativeAudio: input?.includes("audio"),
        context: {
          messages: [
            buildPersistedUserTurnMessage({
              text: "listen",
              media: result.value.mediaPathOffloads,
            }),
            { role: "user", content: "again", timestamp: 2 },
          ],
        },
      });
      expect(replay.messages[0]?.content).toContainEqual({
        type: "audio",
        data: wav.toString("base64"),
        mimeType: "audio/wav",
      });
      expect(resolveAttemptProviderInput(model, cfg)).toBeUndefined();
    });
  },
);

it.each([
  { parent: "google-gemini-cli", runtime: "openclaw", accepted: true },
  { parent: "openclaw", runtime: "google-gemini-cli", accepted: false },
  { parent: "openclaw", runtime: "missing", accepted: false },
  { parent: "google-gemini-cli", runtime: "openclaw", unavailable: true, accepted: false },
  { parent: "openclaw", runtime: "auto", accepted: true },
  { parent: "openclaw", harness: "codex", locked: true, accepted: false },
  { parent: "openclaw", harness: "codex", locked: false, accepted: true },
  { parent: "openclaw", runtime: "openclaw", harness: "codex", locked: true, accepted: false },
  {
    parent: "openclaw",
    runtime: "google-gemini-cli",
    harness: "openclaw",
    locked: true,
    accepted: true,
  },
])(
  "checks a retained recording on runtime $runtime over $parent (harness: $harness, locked: $locked, accepted: $accepted)",
  async ({ parent, runtime, harness, locked, unavailable, accepted }) => {
    await withOpenClawTestState({ label: "runtime-recording" }, async (state) => {
      const params = attachmentParams("runtime-recording", "clip.wav", wav);
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const choice = (id: string) => ({
        agentRuntime: { id, source: "model" as const },
        available: !unavailable || id !== "openclaw",
        input: id === "openclaw" ? ["text" as const, "audio" as const] : ["text" as const],
      });
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: {
          cfg: enabledConfig(state),
          entry: {
            agentRuntimeOverride: runtime,
            agentHarnessId: harness,
            modelSelectionLocked: locked,
          },
        },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          loadGatewayModelCatalog: async () => [],
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => ({
            models: [
              {
                provider: "fixture",
                id: "fixture",
                name: "fixture",
                ...choice(parent),
                runtimeChoices: [choice(parent === "openclaw" ? "google-gemini-cli" : "openclaw")],
              },
            ],
          }),
        },
      });
      if (accepted) {
        assert(result.ok);
        expect(result.value.mediaPathOffloads[0]?.nativeAudio).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("accepts audio input") }),
        );
      }
    });
  },
);

it.each([
  { saved: "plain", allowed: "voice", locked: false, accepted: true },
  { saved: "voice", allowed: "plain", locked: false, accepted: false },
  { saved: "plain", allowed: "voice", locked: true, accepted: false },
  { saved: "voice", allowed: "plain", locked: true, accepted: false },
])(
  "admits a recording against the operator selection $saved -> $allowed (locked: $locked)",
  async ({ saved, allowed, locked, accepted }) => {
    await withOpenClawTestState({ label: "operator-recording" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: `fixture/${allowed}`,
          models: { "fixture/voice": {}, "fixture/plain": {} },
        },
      };
      const operatorAuthority = createTestOperatorAuthority({
        profileId: "limited-operator",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: [`fixture/${allowed}`] } }),
      });
      const params = attachmentParams("operator-recording", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const entry = {
        providerOverride: "fixture",
        modelOverride: saved,
        modelOverrideSource: "user" as const,
        modelSelectionLocked: locked,
      };
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: { provider: "fixture", model: saved } },
        admission: { operatorAuthority },
        abortCleanup: () => {},
        context: {
          getRuntimeConfig: () => cfg,
          logGateway: createSubsystemLogger("test/native-audio"),
          readPreparedModelsList: async () => ({
            models: [
              { id: "plain", provider: "fixture", name: "Plain", input: ["text"] },
              { id: "voice", provider: "fixture", name: "Voice", input: ["text", "audio"] },
            ],
          }),
        },
      });
      expect(entry.modelOverride).toBe(saved);
      if (accepted) {
        assert(result.ok);
        expect(result.value.mediaPathOffloads[0]?.nativeAudio).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("accepts audio input") }),
        );
      }
    });
  },
);

it.each([
  { preferred: "plain", crossProvider: false },
  { preferred: "voice", crossProvider: false },
  { preferred: "voice", crossProvider: true },
  { preferred: "voice", crossProvider: true, agentDenied: true },
  { preferred: "voice", crossProvider: false, agentDenied: true },
  { preferred: "plain", crossProvider: false, agentDenied: true },
])(
  "uses the source agent's $preferred replacement for a denied saved model in both picker and Send (cross provider: $crossProvider, agent restricted: $agentDenied)",
  async ({ preferred, crossProvider, agentDenied }) => {
    await withOpenClawTestState({ label: "source-agent-recording" }, async (state) => {
      const other = preferred === "plain" ? "voice" : "plain";
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        entries: {
          ...cfg.agents?.entries,
          source: { model: { primary: `fixture/${preferred}`, fallbacks: [`fixture/${other}`] } },
        },
        defaults: {
          ...cfg.agents?.defaults,
          model: `fixture/${other}`,
          ...(agentDenied ? { modelPolicy: { allow: ["fixture/plain", "fixture/voice"] } } : {}),
          models: {
            "fixture/voice": {},
            "fixture/plain": {},
            "fixture/old": {},
            ...(crossProvider && !agentDenied ? { "openai/old": {} } : {}),
          },
        },
      };
      const authority = createTestOperatorAuthority({
        profileId: "limited-operator",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({
          cfg,
          policy: { sourceAgent: "source", deny: ["fixture/old"] },
        }),
      });
      const params = attachmentParams("operator-recording", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const entry = {
        ...(crossProvider ? { agentRuntimeOverride: "codex" } : {}),
        providerOverride: crossProvider ? "openai" : "fixture",
        modelOverride: "old",
        modelOverrideSource: "user" as const,
      };
      const savedRef = { provider: entry.providerOverride, model: entry.modelOverride };
      expect(
        createModelVisibilityPolicy({
          cfg,
          agentId: "main",
          catalog: [],
          defaultProvider: "fixture",
          defaultModel: { provider: "fixture", model: other },
        }).allows(savedRef),
      ).toBe(!agentDenied);
      expect(authority.modelPolicy?.allows(savedRef)).toBe(false);
      const context = createModelsListTestContext({ cfg, catalog: [] });
      context.logGateway = createSubsystemLogger("test/native-audio");
      context.readPreparedModelsList = async () => ({
        models: [
          { id: "plain", provider: "fixture", name: "Plain", input: ["text"] },
          { id: "voice", provider: "fixture", name: "Voice", input: ["text", "audio"] },
          { id: "old", provider: "fixture", name: "Hidden" },
        ],
      });
      const readScope = { agentId: "main", sessionKey: params.sessionKey, sessionEntry: entry };
      const read = await prepareSessionModelsList({
        context,
        client: null,
        authority,
        request: {
          agentId: "main",
          params: { view: "configured", sessionKey: params.sessionKey },
          includeManualSelection: true,
          readScope,
        },
        publicationScope: readScope,
        assertCurrent: () => {},
      });
      const picker = read(cfg).catalog;
      expect(picker.models.map((row) => row.id)).toEqual(["plain", "voice"]);
      const expected = agentDenied ? other : preferred;
      expect(picker.modelSelectionPolicy?.defaultModel).toBe(`fixture/${expected}`);
      const { result } = await prepareAttachmentFixture({
        params,
        session: {
          cfg,
          entry,
          resolvedSessionModel: { provider: entry.providerOverride, model: "old" },
        },
        admission: { operatorAuthority: authority },
        abortCleanup: () => {},
        context,
      });
      expect(result.ok).toBe(expected === "voice");
      expect(entry.modelOverride).toBe("old");
    });
  },
);

it("negotiates wildcard model rows and retires a removed fallback with its provider", async () => {
  await withOpenClawTestState({ label: "wildcard-refresh" }, async (state) => {
    const cfg = enabledConfig(state, { mode: "off" });
    cfg.agents = {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: { primary: "custom/blocked", fallbacks: ["remote/z-first"] },
        modelPolicy: { allow: ["remote/*", "local/*"] },
      },
    };
    const authStore = modelAuthStore({
      "remote:key": { type: "api_key", provider: "remote", key: "fixture" },
    });
    const context = createModelsListTestContext({
      cfg,
      preparedAuthStore: authStore,
      catalog: [
        { provider: "remote", id: "z-first", name: "First" },
        { provider: "custom", id: "blocked", name: "Primary" },
      ],
    });
    const list = (includeManualSelection: boolean) =>
      buildModelsListResult({
        source: { kind: "gateway", context },
        agentId: "main",
        params: { view: "configured" },
        includeManualSelection,
      });
    const legacy = await list(false);
    expect(legacy.models.length).toBeGreaterThan(0);
    expect
      .soft(legacy.models.every((row) => !Object.hasOwn(row, "manualSelectionAllowed")))
      .toBe(true);
    const capable = await list(true);
    expect(capable.models.find((row) => row.id === "z-first")?.manualSelectionAllowed).toBe(true);
    const previous = {
      config: cfg,
      agentId: "main",
      authStore,
      providerPlugins: new Map<string, readonly string[]>(),
    };
    const retained = (store: typeof authStore) =>
      retainPublishedModelsList(capable, previous, {
        config: cfg,
        agentId: "main",
        authStore: store,
      });
    expect(retained(authStore).modelSelectionPolicy?.defaultModel).toBe("remote/z-first");
    for (const model of [
      { primary: "local/plain", fallbacks: ["remote/z-first"] },
      { primary: "custom/blocked", fallbacks: ["local/plain", "remote/z-first"] },
    ]) {
      const config = {
        ...cfg,
        agents: { ...cfg.agents, defaults: { ...cfg.agents?.defaults, model } },
      };
      const changed = retainPublishedModelsList(capable, previous, {
        config,
        agentId: "main",
        authStore,
      });
      expect(changed.models.some((row) => row.id === "z-first")).toBe(true);
      expect(changed.modelSelectionPolicy?.defaultModel).toBeNull();
    }
    const retired = retained(modelAuthStore({}));
    expect(retired.models.map((row) => row.provider)).toEqual(["custom"]);
    expect(retired.modelSelectionPolicy?.defaultModel).toBeNull();
    expect(capable.modelSelectionPolicy?.defaultModel).toBe("remote/z-first");
  });
});

it.each([
  { audio: false, enabled: true, operator: false },
  { audio: false, enabled: true, operator: false, channel: true },
  { audio: false, enabled: true, operator: true, channel: true, primaryFirst: true },
  { audio: false, enabled: false, operator: true, channel: true },
  { audio: true, enabled: true, operator: false },
  { audio: false, enabled: true, operator: true },
  { audio: true, enabled: true, operator: true },
  { audio: false, enabled: false, operator: false },
  { audio: false, enabled: false, operator: true },
])(
  "matches wildcard reply selection before recording (audio fallback: $audio, enabled: $enabled, operator: $operator, channel: $channel, primary first: $primaryFirst)",
  async ({ audio, enabled, operator, channel, primaryFirst }) => {
    await withOpenClawTestState({ label: "wildcard-recording" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: {
            primary: channel ? "custom/voice" : "custom/blocked",
            fallbacks: enabled ? ["remote/z-first"] : [],
          },
          modelPolicy: { allow: channel ? ["remote/*", "custom/voice"] : ["remote/*"] },
        },
      };
      if (channel) {
        cfg.channels = { modelByChannel: { mattermost: { "chan-alpha": "custom/blocked" } } };
      }
      const row = (provider: string, id: string, recording: boolean) => ({
        provider,
        id,
        name: id,
        api: "openai-responses" as const,
        baseUrl: `https://${provider}.invalid/v1`,
        input: recording ? ["text" as const, "audio" as const] : ["text" as const],
      });
      const entries = [
        row("custom", "blocked", !audio),
        ...(primaryFirst ? [row("custom", "voice", true)] : []),
        row("remote", "z-first", audio),
        row("remote", "a-second", !audio),
        ...(channel && !primaryFirst ? [row("custom", "voice", true)] : []),
      ];
      const authority = operator
        ? createTestOperatorAuthority({
            profileId: "restricted",
            scopes: ["operator.write"],
            modelPolicy: prepareOperatorModelPolicy({
              cfg,
              policy: {
                allow: ["custom/voice", "custom/blocked", "remote/a-second", "remote/z-first"],
              },
            }),
          })
        : undefined;
      const reply = createInitialState(cfg, "custom", channel ? "voice" : "blocked", {
        model: "blocked",
        primaryProvider: "custom",
        primaryModel: "blocked",
        preparedModelCatalog: { entries, routeVariants: entries },
        operatorAuthority: authority,
      });
      if (enabled) {
        await expect(reply).resolves.toMatchObject(
          primaryFirst
            ? { provider: "custom", model: "voice" }
            : { provider: "remote", model: "z-first" },
        );
      } else {
        await expect(reply).rejects.toThrow(/model fallback is disabled/);
      }
      const context = createModelsListTestContext({
        cfg,
        catalog: entries,
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "custom:key": { type: "api_key", provider: "custom", key: "fixture" },
          "remote:key": { type: "api_key", provider: "remote", key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const params = attachmentParams("wildcard", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const entry = makeEntry(
        channel
          ? channelEntry
          : { providerOverride: "custom", modelOverride: "blocked", modelOverrideSource: "user" },
      );
      const readScope = {
        agentId: "main",
        sessionKey: params.sessionKey,
        sessionEntry: entry,
        turnModel: await resolveGatewaySessionTurnModelRef({
          cfg,
          sessionKey: params.sessionKey,
          agentId: "main",
          entry,
        }),
      };
      const read = await prepareSessionModelsList({
        context,
        client: null,
        authority,
        request: {
          agentId: "main",
          params: { view: "configured", sessionKey: params.sessionKey },
          includeManualSelection: true,
          readScope,
        },
        publicationScope: readScope,
        assertCurrent: () => {},
      });
      const { catalog } = read(cfg);
      expect
        .soft(catalog.modelSelectionPolicy?.defaultModel)
        .toBe(primaryFirst ? "custom/voice" : enabled ? "remote/z-first" : null);
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: readScope.turnModel },
        admission: { operatorAuthority: authority },
        abortCleanup: () => {},
        context,
      });
      expect(result.ok).toBe(primaryFirst || (enabled && audio));
      expect(entry.modelOverride).toBe(channel ? undefined : "blocked");
    });
  },
);

it.each([
  { primary: "plain", channel: "voice", operator: false },
  { primary: "voice", channel: "plain", operator: false },
  { primary: "plain", channel: "voice", operator: true },
  { primary: "voice", channel: "plain", operator: true },
])(
  "uses channel $channel instead of $primary for a denied pin (operator: $operator)",
  async ({ primary, channel, operator }) => {
    await withOpenClawTestState({ label: "channel-recording" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: `fixture/${primary}`,
          modelPolicy: { allow: ["fixture/voice", "fixture/plain"] },
        },
      };
      cfg.channels = { modelByChannel: { mattermost: { "chan-alpha": `fixture/${channel}` } } };
      const entry = makeEntry({
        ...channelEntry,
        providerOverride: "fixture",
        modelOverride: "old",
        modelOverrideSource: "user",
      });
      const key = "agent:main:mattermost:channel:chan-alpha";
      const authority = operator
        ? createTestOperatorAuthority({
            profileId: "operator",
            scopes: ["operator.write"],
            modelPolicy: prepareOperatorModelPolicy({
              cfg,
              policy: { allow: ["fixture/voice", "fixture/plain"] },
            }),
          })
        : undefined;
      const copy = { ...entry };
      const reply = await createInitialState(cfg, "fixture", primary, {
        model: "old",
        primaryProvider: "fixture",
        primaryModel: channel,
        sessionEntry: copy,
        sessionKey: key,
        sessionStore: { [key]: copy },
        operatorAuthority: authority,
      });
      expect(reply.model).toBe(channel);
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        sessionKey: key,
        agentId: "main",
        entry,
      });
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key,
        entry,
        store: { [key]: entry },
        storePath: "",
        skipTranscriptUsageFallback: true,
        lightweightListRow: true,
      });
      expect.soft([row.model, turn?.model]).toEqual([reply.model, reply.model]);
      const params = attachmentParams("channel", "clip.wav", wav, { message: "", sessionKey: key });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const context = createModelsListTestContext({
        cfg,
        catalog: ["voice", "plain", "old"].map((id) => ({
          id,
          provider: "fixture",
          name: id,
          api: "openai-responses" as const,
          baseUrl: "https://fixture.invalid/v1",
          input: id === "voice" ? ["text" as const, "audio" as const] : ["text" as const],
        })),
        preparedAuthStore: modelAuthStore({
          "fixture:test": { type: "api_key", provider: "fixture", key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: turn },
        admission: { operatorAuthority: authority },
        abortCleanup: () => {},
        context,
      });
      expect(result.ok).toBe(channel === "voice");
      expect(entry.modelOverride).toBe("old");
    });
  },
);

it.each([
  { permitted: true, operator: true },
  { permitted: false, operator: true },
  { permitted: true, operator: false },
])(
  "admits a recording on the replacement only when the missing pin is denied (permitted: $permitted, operator: $operator)",
  async ({ permitted, operator }) => {
    await withOpenClawTestState({ label: "missing-recording" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: operator
            ? "fixture/voice"
            : { primary: "custom/blocked", fallbacks: ["fixture/voice"] },
          modelPolicy: { allow: ["fixture/*"] },
        },
      };
      const operatorAuthority = operator
        ? createTestOperatorAuthority({
            profileId: "operator",
            scopes: ["operator.write"],
            modelPolicy: prepareOperatorModelPolicy({
              cfg,
              policy: { allow: ["fixture/voice", ...(permitted ? ["fixture/removed"] : [])] },
            }),
          })
        : undefined;
      const entry = makeEntry({
        providerOverride: "fixture",
        modelOverride: "removed",
        modelOverrideSource: "user",
      });
      const params = attachmentParams("missing-recording", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        agentId: "main",
        sessionKey: params.sessionKey,
        entry,
      });
      expect(turn?.model).toBe("removed");
      const context = createModelsListTestContext({
        cfg,
        catalog: [
          {
            provider: "fixture",
            id: "voice",
            name: "Voice",
            api: "openai-responses",
            baseUrl: "https://fixture.invalid/v1",
            input: ["text", "audio"],
          },
        ],
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "fixture:test": { type: "api_key", provider: "fixture", key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const scope = {
        agentId: "main",
        sessionKey: params.sessionKey,
        sessionEntry: entry,
        turnModel: turn,
      };
      const read = await prepareSessionModelsList({
        context,
        client: null,
        authority: operatorAuthority,
        request: {
          agentId: "main",
          params: { view: "configured", sessionKey: params.sessionKey },
          includeManualSelection: true,
          readScope: scope,
        },
        publicationScope: scope,
        assertCurrent: () => {},
      });
      const picker = read(cfg).catalog;
      expect(picker.modelSelectionPolicy?.defaultModel).toBe("fixture/voice");
      const missing = picker.models.find((row) => row.id === "removed");
      if (permitted) {
        expect(missing).toMatchObject({ provider: "fixture", available: false });
        expect(missing?.input ?? []).not.toContain("audio");
      } else {
        expect(missing).toBeUndefined();
      }
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: turn },
        admission: { operatorAuthority },
        abortCleanup: () => {},
        context,
      });
      expect(result.ok).toBe(!permitted);
      expect(entry.modelOverride).toBe("removed");
    });
  },
);

it.each([
  { saved: "voice", allowed: "plain", withRole: false },
  { saved: "plain", allowed: "voice", withRole: false, runtime: "codex" },
  { saved: "plain", allowed: "voice", withRole: true, runtime: "codex" },
  { saved: "plain", allowed: "voice", withRole: false },
  { saved: "voice", allowed: "plain", withRole: true },
  { saved: "plain", allowed: "voice", withRole: true },
])(
  "resets an agent-denied recording model $saved to $allowed (permissive operator: $withRole, runtime: $runtime)",
  async ({ saved, allowed, withRole, runtime }) => {
    await withOpenClawTestState({ label: "agent-only-recording" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: `fixture/${allowed}`,
          modelPolicy: { allow: [`fixture/${allowed}`] },
        },
      };
      const operatorAuthority = withRole
        ? createTestOperatorAuthority({
            profileId: "operator",
            scopes: ["operator.write"],
            modelPolicy: prepareOperatorModelPolicy({
              cfg,
              policy: { allow: ["fixture/voice", "fixture/plain"] },
            }),
          })
        : undefined;
      const entry = {
        agentRuntimeOverride: runtime,
        providerOverride: "fixture",
        modelOverride: saved,
        modelOverrideSource: "user" as const,
      };
      const params = attachmentParams("agent-denied", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: { provider: "fixture", model: saved } },
        admission: { operatorAuthority },
        abortCleanup: () => {},
        context: {
          getRuntimeConfig: () => cfg,
          logGateway: createSubsystemLogger("test/native-audio"),
          readPreparedModelsList: async () => ({
            models: [
              {
                id: "voice",
                provider: "fixture",
                name: "Voice",
                manualSelectionAllowed: allowed === "voice",
                input: ["text", "audio"],
              },
              {
                id: "plain",
                provider: "fixture",
                name: "Plain",
                manualSelectionAllowed: allowed === "plain",
                input: ["text"],
              },
            ],
          }),
        },
      });
      expect(result.ok).toBe(allowed === "voice");
      expect(entry.modelOverride).toBe(saved);
    });
  },
);

it.each(["different", "incomplete", "self"])(
  "compares automatic Codex cleanup with the reply builder (%s origin)",
  async (origin) => {
    await withOpenClawTestState({ label: "codex-auto-lineage" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: "openai/gpt-x",
          models: { "openai/gpt-x": { agentRuntime: { id: "codex" } }, "fixture/voice": {} },
        },
      };
      const sessionKey = "agent:main:codex-child",
        parentSessionKey = "agent:main:codex-parent";
      const entry = makeEntry({
        parentSessionKey,
        providerOverride: "openai",
        modelOverride: "gpt-x",
        modelOverrideSource: "auto",
        modelOverrideRouteResolution: "resolved",
        modelOverrideFallbackOriginProvider: origin === "different" ? "another" : "openai",
        modelOverrideFallbackOriginModel: origin === "incomplete" ? undefined : "gpt-x",
      });
      const parent = makeEntry({
        providerOverride: "fixture",
        modelOverride: "voice",
        modelOverrideSource: "user",
      });
      const store = { [sessionKey]: entry, [parentSessionKey]: parent };
      const copy = { ...entry };
      const reply = await createInitialState(cfg, "openai", "gpt-x", {
        sessionEntry: copy,
        sessionKey,
        parentSessionKey,
        sessionStore: { ...store, [sessionKey]: copy },
      });
      expect(reply.model).toBe(origin === "self" ? "gpt-x" : "voice");
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key: sessionKey,
        entry,
        store,
        storePath: "",
        lightweightListRow: true,
        skipTranscriptUsageFallback: true,
      });
      expect(row.model).toBe(reply.model);
      expect(entry.modelOverride).toBe("gpt-x");
    });
  },
);

it.each([false, true])(
  "refuses an explicitly non-chat saved model before a policy reset (operator: %s)",
  async (operator) => {
    await withOpenClawTestState({ label: "blocked-nonchat" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: "fixture/voice",
          modelPolicy: {
            allow: ["fixture/voice", "other/*", ...(operator ? ["fixture/removed"] : [])],
          },
        },
      };
      const sessionKey = "agent:main:nonchat";
      const entry = makeEntry({
        providerOverride: "fixture",
        modelOverride: "removed",
        modelOverrideSource: "user",
      });
      const entries = [
        { provider: "fixture", id: "removed", name: "Disabled", inference: { chat: false } },
        {
          provider: "fixture",
          id: "voice",
          name: "Voice",
          api: "openai-responses" as const,
          baseUrl: "https://fixture.invalid/v1",
          input: ["text" as const, "audio" as const],
        },
      ];
      const catalog = { entries, routeVariants: entries, authoritative: true };
      const authority = operator
        ? createTestOperatorAuthority({
            profileId: "operator",
            scopes: ["operator.write"],
            modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: ["fixture/voice"] } }),
          })
        : undefined;
      const original = { ...entry };
      await expect(
        createInitialState(cfg, "fixture", "voice", {
          model: "removed",
          operatorAuthority: authority,
          sessionEntry: entry,
          sessionKey,
          sessionStore: { [sessionKey]: entry },
          preparedModelCatalog: catalog,
        }),
      ).rejects.toThrow(/support chat/);
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        agentId: "main",
        sessionKey,
        entry,
        catalog,
      });
      expect.soft(turn?.model).toBe("removed");
      const context = createModelsListTestContext({
        cfg,
        catalog: entries,
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "fixture:test": { type: "api_key", provider: "fixture", key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const scope = { agentId: "main", sessionKey, sessionEntry: entry, turnModel: turn };
      const read = await prepareSessionModelsList({
        context,
        client: null,
        authority,
        request: {
          agentId: "main",
          params: { view: "configured", sessionKey },
          includeManualSelection: true,
          readScope: scope,
        },
        publicationScope: scope,
        assertCurrent: () => {},
      });
      expect.soft(read(cfg).catalog.modelSelectionPolicy?.defaultModel).toBeNull();
      if (authority) {
        const policy = prepareOperatorModelPolicyPresentation({
          cfg,
          policy: authority.modelPolicy,
          scopes: authority.scopes,
          rolePolicy: authority.rolePolicy,
        })?.forAgent("main", entries, scope);
        assert(policy);
        expect
          .soft(policy.metadata({ swarmEnabled: false }).modelSelectionPolicy?.defaultModel)
          .toBeNull();
        expect
          .soft(
            policy.defaults({ model: "voice", modelProvider: "fixture", contextTokens: null })
              .model,
          )
          .toBeNull();
      }
      const row = buildGatewaySessionRow({
        cfg,
        key: sessionKey,
        entry,
        agentId: "main",
        store: { [sessionKey]: entry },
        storePath: "",
        modelCatalog: entries,
        lightweightListRow: true,
        skipTranscriptUsageFallback: true,
      });
      expect(row.model).toBe("removed");
      const params = attachmentParams("unsupported", "clip.wav", wav, { message: "", sessionKey });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: turn },
        admission: { operatorAuthority: authority },
        abortCleanup: () => {},
        context,
      });
      expect(result.ok).toBe(false);
      expect(entry).toEqual(original);
    });
  },
);

it.each(["voice", "plain"])(
  "keeps a matching originless automatic %s choice ahead of an opposite parent",
  async (primary) => {
    await withOpenClawTestState({ label: "matching-automatic" }, async (state) => {
      const other = primary === "voice" ? "plain" : "voice";
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: `fixture/${primary}`,
          modelPolicy: { allow: ["fixture/voice", "fixture/plain"] },
        },
      };
      const sessionKey = "agent:main:matching-auto",
        parentSessionKey = "agent:main:parent-auto";
      const entry = makeEntry({
        parentSessionKey,
        providerOverride: "fixture",
        modelOverride: primary,
        modelOverrideSource: "auto",
      });
      const parent = makeEntry({
        providerOverride: "fixture",
        modelOverride: other,
        modelOverrideSource: "user",
      });
      const store = { [sessionKey]: entry, [parentSessionKey]: parent };
      const copy = { ...entry };
      const reply = await createInitialState(cfg, "fixture", primary, {
        sessionEntry: copy,
        sessionStore: { ...store, [sessionKey]: copy },
        sessionKey,
        parentSessionKey,
      });
      expect(reply.model).toBe(primary);
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key: sessionKey,
        entry,
        store,
        storePath: "",
        skipTranscriptUsageFallback: true,
        lightweightListRow: true,
      });
      expect(row.model).toBe(reply.model);
      expect(entry.modelOverride).toBe(primary);
    });
  },
);

it.each(["voice", "plain"])(
  "uses the permitted %s primary for an absent denied pin only",
  async (primary) => {
    await withOpenClawTestState({ label: "absent-denied" }, async (state) => {
      for (const kind of ["denied", "allowed", "locked"]) {
        const cfg = enabledConfig(state, { mode: "off" });
        cfg.agents = {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            model: `fixture/${primary}`,
            modelPolicy: {
              allow: [`fixture/${primary}`, ...(kind === "allowed" ? ["fixture/removed"] : [])],
            },
          },
        };
        const sessionKey = `agent:main:missing-${kind}`;
        const entry = makeEntry({
          providerOverride: "fixture",
          modelOverride: "removed",
          modelOverrideSource: "user",
          modelSelectionLocked: kind === "locked",
        });
        const row = buildGatewaySessionRow({
          cfg,
          agentId: "main",
          key: sessionKey,
          entry,
          store: { [sessionKey]: entry },
          storePath: "",
          skipTranscriptUsageFallback: true,
          lightweightListRow: true,
        });
        const turn = await resolveGatewaySessionTurnModelRef({
          cfg,
          agentId: "main",
          sessionKey,
          entry,
        });
        const expected = kind === "denied" ? primary : "removed";
        expect.soft([row.model, turn?.model]).toEqual([expected, expected]);
        const params = attachmentParams(`absent-${kind}`, "clip.wav", wav, {
          sessionKey,
          message: "",
        });
        assert(params.attachments[0]);
        Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
        const { result } = await prepareAttachmentFixture({
          params,
          session: { cfg, entry, resolvedSessionModel: turn },
          abortCleanup: () => {},
          context: {
            getRuntimeConfig: () => cfg,
            logGateway: createSubsystemLogger("test/native-audio"),
            readPreparedModelsList: async () => ({
              models: [
                {
                  id: primary,
                  name: primary,
                  provider: "fixture",
                  input: primary === "voice" ? ["text", "audio"] : ["text"],
                },
              ],
            }),
          },
        });
        expect(result.ok).toBe(expected === "voice");
        expect(entry.modelOverride).toBe("removed");
      }
    });
  },
);

it.each([false, true])(
  "applies current agent policy to a due primary retry (fallback enabled: %s)",
  async (enabled) => {
    await withOpenClawTestState({ label: "retry-policy" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: { primary: "custom/voice", fallbacks: enabled ? ["remote/plain"] : [] },
          modelPolicy: { allow: ["remote/*"] },
        },
      };
      const sessionKey = `agent:main:retry-policy-${enabled}`;
      const entry = makeEntry({
        providerOverride: "remote",
        modelOverride: "plain",
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "custom",
        modelOverrideFallbackOriginModel: "voice",
      });
      const entries = [
        {
          provider: "custom",
          id: "voice",
          name: "Voice",
          api: "openai-responses" as const,
          baseUrl: "https://custom.invalid/v1",
          input: ["text" as const, "audio" as const],
        },
        {
          provider: "remote",
          id: "plain",
          name: "Plain",
          api: "openai-responses" as const,
          baseUrl: "https://remote.invalid/v1",
          input: ["text" as const],
        },
      ];
      const preparedModelCatalog = { entries, routeVariants: entries };
      const copy = { ...entry };
      const session = {
        sessionKey,
        sessionEntry: copy,
        sessionStore: { [sessionKey]: copy },
        primaryProvider: "custom",
        primaryModel: "voice",
        preparedModelCatalog,
      };
      const reply = createInitialState(cfg, "custom", "voice", {
        ...session,
        skipStoredModelOverride: true,
      });
      if (enabled) {
        await expect(reply).resolves.toMatchObject({ provider: "remote", model: "plain" });
      } else {
        await expect(reply).rejects.toThrow(/model fallback is disabled/);
      }
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        agentId: "main",
        sessionKey,
        entry,
        catalog: preparedModelCatalog,
      });
      expect(turn?.probeFallback).toEqual({ provider: "remote", model: "plain" });
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key: sessionKey,
        entry,
        store: { [sessionKey]: entry },
        storePath: "",
        skipTranscriptUsageFallback: true,
        lightweightListRow: true,
      });
      expect.soft(row.modelOverrideSource).toBeNull();
      const context = createModelsListTestContext({
        cfg,
        catalog: entries,
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "custom:key": { type: "api_key", provider: "custom", key: "fixture" },
          "remote:key": { type: "api_key", provider: "remote", key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const scope = { agentId: "main", sessionKey, sessionEntry: entry, turnModel: turn };
      for (const authority of [
        undefined,
        createTestOperatorAuthority({
          profileId: "operator",
          scopes: ["operator.write"],
          modelPolicy: prepareOperatorModelPolicy({
            cfg,
            policy: { allow: ["custom/voice", "remote/plain"] },
          }),
        }),
      ]) {
        const read = await prepareSessionModelsList({
          context,
          client: null,
          authority,
          request: {
            agentId: "main",
            params: { view: "configured", sessionKey },
            includeManualSelection: true,
            readScope: scope,
          },
          publicationScope: scope,
          assertCurrent: () => {},
        });
        const picker = read(cfg);
        expect
          .soft(picker.catalog.modelSelectionPolicy?.defaultModel)
          .toBe(enabled ? "remote/plain" : null);
        expect
          .soft(picker.catalog.models.find((m) => m.id === "voice")?.manualSelectionAllowed)
          .toBe(false);
        if (turn) {
          expect.soft(picker.resolveAllowedModel(turn)?.model).toBe(enabled ? "plain" : undefined);
        }
        const params = attachmentParams("due-policy", "clip.wav", wav, { sessionKey, message: "" });
        assert(params.attachments[0]);
        Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
        const { result } = await prepareAttachmentFixture({
          params,
          session: { cfg, entry, resolvedSessionModel: turn },
          admission: { operatorAuthority: authority },
          abortCleanup: () => {},
          context,
        });
        expect.soft(result.ok).toBe(false);
      }
      expect(entry.modelOverride).toBe("plain");
      expect(entry.modelOverrideSource).toBe("auto");
    });
  },
);

it.each(["plain", "voice"])(
  "uses the first reply attempt for a due or suppressed retry of %s",
  async (primary) => {
    await withOpenClawTestState({ label: "first-attempt" }, async (state) => {
      const fallback = primary === "voice" ? "plain" : "voice";
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: { primary: `fixture/${primary}`, fallbacks: [`fixture/${fallback}`] },
          models: { "fixture/voice": {}, "fixture/plain": {} },
        },
      };
      const sessionKey = `agent:main:retry-${primary}`;
      const entry = makeEntry({
        providerOverride: "fixture",
        modelOverride: fallback,
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "fixture",
        modelOverrideFallbackOriginModel: primary,
      });
      const context = createModelsListTestContext({
        cfg,
        catalog: ["voice", "plain"].map((id) => ({
          id,
          name: id,
          provider: "fixture",
          api: "openai-responses" as const,
          baseUrl: "https://fixture.invalid/v1",
          input: id === "voice" ? ["text" as const, "audio" as const] : ["text" as const],
        })),
        preparedAuthStore: modelAuthStore({
          "fixture:test": { type: "api_key", provider: "fixture", key: "fixture" },
        }),
      });
      context.logGateway = createSubsystemLogger("test/native-audio");
      for (const phase of ["operator", "locked", "due", "suppressed"]) {
        const current = { ...entry, modelSelectionLocked: phase === "locked" };
        const original = { ...current };
        const read = () =>
          resolveReplyStoredModelSelection({
            sessionEntry: current,
            sessionStore: { [sessionKey]: current },
            sessionKey,
            defaultProvider: "fixture",
            defaultModel: primary,
            primaryProvider: "fixture",
            primaryModel: primary,
            sessionModelSelectionLocked: current.modelSelectionLocked,
            hasResolvedTurnModelOverride: false,
          });
        const reply = await read();
        const operatorAuthority =
          phase === "operator"
            ? createTestOperatorAuthority({
                profileId: "restricted",
                scopes: ["operator.write"],
                modelPolicy: prepareOperatorModelPolicy({
                  cfg,
                  policy: { allow: [`fixture/${fallback}`] },
                }),
              })
            : undefined;
        const probe = reply.autoFallbackPrimaryProbe;
        const first =
          probe && (!operatorAuthority?.modelPolicy || operatorAuthority.modelPolicy.allows(probe))
            ? probe
            : reply.modelOverride;
        expect(first?.model).toBe(phase === "due" ? primary : fallback);
        const turn = await resolveGatewaySessionTurnModelRef({
          cfg,
          agentId: "main",
          entry: current,
          sessionKey,
        });
        const params = attachmentParams(`retry-${phase}`, "clip.wav", wav, {
          message: "",
          sessionKey,
        });
        assert(params.attachments[0]);
        Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
        const { result } = await prepareAttachmentFixture({
          params,
          session: { cfg, entry: current, resolvedSessionModel: turn },
          admission: { operatorAuthority },
          abortCleanup: () => {},
          context,
        });
        expect.soft(result.ok).toBe(first?.model === "voice");
        expect((await read()).autoFallbackPrimaryProbe).toEqual(reply.autoFallbackPrimaryProbe);
        expect(current).toEqual(original);
        if (phase === "due" && probe) {
          markAutoFallbackPrimaryProbe({ probe, sessionKey });
        }
      }
    });
  },
);

it.each([
  { saved: "voice", primary: "plain", origin: false, locked: false },
  { saved: "plain", primary: "voice", origin: false, locked: false },
  { saved: "voice", primary: "plain", origin: true, locked: false },
  { saved: "voice", primary: "plain", origin: false, locked: true },
])(
  "matches reply selection for an automatic $saved pin (origin: $origin, locked: $locked)",
  async ({ saved, primary, origin, locked }) => {
    await withOpenClawTestState({ label: "auto-recording" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: `fixture/${primary}`,
          models: { "fixture/voice": {}, "fixture/plain": {} },
        },
      };
      const params = attachmentParams("auto-recording", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const entry = {
        sessionId: "auto",
        updatedAt: 1,
        modelOverride: saved,
        providerOverride: "fixture",
        modelOverrideSource: "auto" as const,
        modelSelectionLocked: locked,
        ...(origin
          ? {
              modelOverrideFallbackOriginProvider: "fixture",
              modelOverrideFallbackOriginModel: primary,
            }
          : {}),
      };
      const sessionKey = params.sessionKey;
      const store = { [sessionKey]: entry };
      const reply = await resolveReplyStoredModelSelection({
        sessionEntry: entry,
        sessionStore: store,
        sessionKey,
        defaultProvider: "fixture",
        defaultModel: primary,
        primaryProvider: "fixture",
        primaryModel: primary,
        sessionModelSelectionLocked: locked,
        hasResolvedTurnModelOverride: false,
      });
      const stored = reply.modelOverride?.model ?? primary;
      expect(stored).toBe(origin || locked ? saved : primary);
      const expected = reply.autoFallbackPrimaryProbe?.model ?? stored;
      expect(expected).toBe(locked ? saved : primary);
      const model = await resolveGatewaySessionTurnModelRef({
        cfg,
        sessionKey,
        agentId: "main",
        entry,
      });
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key: sessionKey,
        entry,
        store,
        storePath: "",
        skipTranscriptUsageFallback: true,
        lightweightListRow: true,
      });
      expect([row.model, model?.model]).toEqual([expected, expected]);
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: model },
        abortCleanup: () => {},
        context: {
          getRuntimeConfig: () => cfg,
          logGateway: createSubsystemLogger("test/native-audio"),
          readPreparedModelsList: async () => ({
            models: [
              { id: "voice", provider: "fixture", name: "Voice", input: ["text", "audio"] },
              { id: "plain", provider: "fixture", name: "Plain", input: ["text"] },
            ],
          }),
        },
      });
      expect(result.ok).toBe(expected === "voice");
      expect(entry.modelOverride).toBe(saved);
    });
  },
);

it.each(["openclaw", "codex"])(
  "keeps the compatible %s choice on a permitted replacement in both picker and Send",
  async (runtime) => {
    await withOpenClawTestState({ label: "replacement-runtime" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          model: "openai/allowed",
          models: { "openai/allowed": { pickerRuntimes: [runtime] } },
        },
      };
      const authority = createTestOperatorAuthority({
        profileId: "limited-operator",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: ["openai/allowed"] } }),
      });
      const params = attachmentParams("runtime-replacement", "clip.wav", wav, { message: "" });
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const entry = {
        providerOverride: "openai",
        modelOverride: "hidden",
        modelOverrideSource: "user" as const,
        agentRuntimeOverride: runtime,
      };
      const context = createModelsListTestContext({ cfg, catalog: [] });
      context.logGateway = createSubsystemLogger("test/native-audio");
      const choice = (id: string) => ({
        agentRuntime: { id, source: "model" as const },
        available: true,
        ...(id === "openclaw" ? { input: ["text" as const, "audio" as const] } : {}),
      });
      const parent = runtime === "openclaw" ? "codex" : "openclaw";
      const row = {
        provider: "openai",
        id: "allowed",
        name: "Allowed",
        ...choice(parent),
        runtimeChoices: [choice(runtime)],
      };
      context.readPreparedModelsList = async () => ({ models: [row] });
      const readScope = {
        agentId: "main",
        sessionKey: params.sessionKey,
        sessionEntry: entry,
        turnModel: { provider: "openai", model: "hidden" },
      };
      const read = await prepareSessionModelsList({
        context,
        client: null,
        authority,
        request: {
          agentId: "main",
          params: { view: "configured", sessionKey: params.sessionKey },
          includeManualSelection: true,
          readScope,
        },
        publicationScope: readScope,
        assertCurrent: () => {},
      });
      const replacement = read(cfg).catalog.models[0];
      expect(replacement?.agentRuntime?.id).toBe(parent);
      const active = replacement?.runtimeChoices?.find(
        (candidate) => candidate.agentRuntime.id === runtime,
      );
      expect(active?.agentRuntime).toMatchObject({ id: runtime, source: "session" });
      expect(active?.input?.includes("audio") ?? false).toBe(runtime === "openclaw");
      expect(row.agentRuntime.id).toBe(parent);
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: readScope.turnModel },
        admission: { operatorAuthority: authority },
        abortCleanup: () => {},
        context,
      });
      expect(result.ok).toBe(runtime === "openclaw");
    });
  },
);

it.each([false, true])(
  "accepts a discovered Responses recording retained only by the current session picker (inherited: %s)",
  async (inherited) => {
    await withOpenClawTestState({ label: "retained-responses" }, async (state) => {
      const cfg = enabledConfig(state, { mode: "off" });
      const provider = "clawrouter";
      const id = "openai/fixture";
      const model = {
        provider,
        id,
        name: "Audio",
        api: "openai-responses" as const,
        baseUrl: "https://router.example/v1",
        input: ["text" as const, "audio" as const],
        inference: { chat: true, chatEvidence: "unlikely" as const },
      };
      const entry = inherited
        ? { parentSessionKey: "agent:main:parent" }
        : { providerOverride: provider, modelOverride: id };
      const context = createModelsListTestContext({
        cfg,
        catalog: [model],
        catalogComplete: true,
        preparedAuthStore: modelAuthStore({
          "clawrouter:default": { type: "api_key", provider, key: "fixture" },
        }),
      });
      const params = attachmentParams("retained-responses", "clip.wav", wav);
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const request = {
        source: { kind: "gateway" as const, context },
        agentId: "main",
        params: { view: "configured" as const },
        readScope: {
          agentId: "main",
          sessionKey: params.sessionKey,
          sessionEntry: entry,
          ...(inherited ? { turnModel: { provider, model: id } } : {}),
        },
      };
      const ordinary = await buildModelsListResult(request);
      expect(ordinary.models.some((row) => row.id === id)).toBe(false);
      const picker = await buildModelsListResult({ ...request, includeManualSelection: true });
      expect(picker.models.find((row) => row.id === id)?.input).toContain("audio");
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: { provider, model: id } },
        abortCleanup: () => {},
        context: {
          ...context,
          logGateway: createSubsystemLogger("test/native-audio"),
        },
      });
      assert(result.ok);
      expect(result.value.mediaPathOffloads[0]?.nativeAudio).toBe(true);
    });
  },
);

it.each([true, false])(
  "uses the discovered Responses endpoint when refreshed audio support is %s",
  async (supported) => {
    await withOpenClawTestState({ label: "refresh-recording" }, async (state) => {
      const params = attachmentParams("discovery", "clip.wav", wav);
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const cfg = enabledConfig(state, { mode: "off" });
      const route = { api: "openai-responses" as const, baseUrl: "https://fixture.invalid/v1" };
      const row = {
        ...route,
        provider: "fixture",
        id: "fixture",
        name: "fixture",
        input: supported ? ["text" as const] : ["text" as const, "audio" as const],
      };
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => ({ models: [row] }),
          loadGatewayModelCatalogSnapshot: async () => ({
            agentId: "main",
            agentDir: state.agentDir(),
            catalogComplete: true,
            workspaceDir: state.workspaceDir,
            config: cfg,
            entries: [row],
            routeVariants: [],
            acceptedDiscoveryOrigins: [{ provider: "fixture" }],
          }),
        },
      });
      assert(result.ok);
      expect(result.value.mediaPathOffloads[0]?.nativeAudio).toBe(true);
      const resolved = {
        ...row,
        input: ["text" as const],
        [Symbol.for("openclaw.internal.endpoint-input.v1")]: {
          ...route,
          modalities: supported ? ["text", "audio"] : ["text"],
        },
      };
      const input = resolveAttemptProviderInput(resolved, cfg);
      const request = materializeProviderContext({
        workspaceDir: state.workspaceDir,
        supportsNativeAudio: input?.includes("audio"),
        context: {
          messages: [
            buildPersistedUserTurnMessage({
              text: "listen",
              media: result.value.mediaPathOffloads,
            }),
          ],
        },
      });
      if (supported) {
        expect((await request).messages[0]?.content).toContainEqual({
          type: "audio",
          data: wav.toString("base64"),
          mimeType: "audio/wav",
        });
      } else {
        await expect(request).rejects.toThrow(/accepts audio input/);
      }
    });
  },
);

it("rejects a recording identified only by its filename and MIME hint", async () => {
  await withOpenClawTestState({ label: "invalid-recording" }, async (state) => {
    const params = attachmentParams("invalid-recording", "clip.wav", Buffer.from("a"));
    assert(params.attachments[0]);
    Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
    const { result, respond } = await prepareAttachmentFixture({
      params,
      session: { cfg: enabledConfig(state) },
      abortCleanup: () => {},
      context: {
        logGateway: createSubsystemLogger("test/native-audio"),
        getRuntimeConfig: () => enabledConfig(state),
        readPreparedModelsList: async () => recordingCatalog(),
        loadGatewayModelCatalog: async () => [
          {
            id: "fixture",
            provider: "fixture",
            name: "fixture",
            api: "openai-responses",
            input: ["text", "audio"],
          },
        ],
      },
    });
    expect(result.ok).toBe(false);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringMatching(/WAV or MP3/) }),
    );
  });
});

it.each([[17], [9, 8]])(
  "rejects 17 MiB of recordings at admission (%s MiB first)",
  async (first, second = 0) => {
    await withOpenClawTestState({ label: "oversized-native-audio" }, async (state) => {
      const clip = Buffer.alloc(first * 1024 * 1024);
      wav.copy(clip);
      clip.writeUInt32LE(clip.length - 8, 4);
      clip.writeUInt32LE(clip.length - 44, 40);
      const params = attachmentParams("large-audio", "clip.wav", clip, { message: "" });
      if (second) {
        const next = clip.subarray(0, second * 1024 * 1024);
        next.writeUInt32LE(next.length - 8, 4);
        next.writeUInt32LE(next.length - 44, 40);
        const other = attachmentParams("large-audio", "second.wav", next);
        assert(other.attachments[0]);
        params.attachments.push(
          Object.assign(other.attachments[0], { type: "native-audio", mimeType: "audio/wav" }),
        );
      }
      assert(params.attachments[0]);
      Object.assign(params.attachments[0], { type: "native-audio", mimeType: "audio/wav" });
      const { result, respond } = await prepareAttachmentFixture({
        params,
        session: { cfg: enabledConfig(state, { mode: "off" }) },
        abortCleanup: () => {},
        context: {
          logGateway: createSubsystemLogger("test/native-audio"),
          getRuntimeConfig: () => enabledConfig(state),
          readPreparedModelsList: async () => recordingCatalog(),
          loadGatewayModelCatalog: async () => [
            {
              id: "fixture",
              provider: "fixture",
              name: "Audio",
              api: "openai-responses",
              input: ["text", "audio"],
            },
          ],
        },
      });
      expect(result.ok).toBe(false);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: expect.stringMatching(/exceeds.*limit.*shorter clip or fewer recordings/i),
        }),
      );
    });
  },
);
