import { expect, it } from "vitest";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { mediaModels } from "./media-config.test-support.js";
import { grantTurnAudio, resolveApprovedTurnAudio, resolveTurnAudio } from "./turn-audio.js";

const clip = { path: "/inbound/note.ogg", contentType: "audio/ogg; codecs=opus" };

function config(ogg: "original" | "with-transcript" = "with-transcript"): OpenClawConfig {
  const models = mediaModels("optin", "voice", ["text", "audio"], { api: "openai-responses" });
  models.providers.optin!.models[0]!.mediaInput = { audio: { ogg } };
  return { models };
}

function grant(ctx: MsgContext, cfg = config()) {
  const recorder = {} as UserTurnTranscriptRecorder;
  grantTurnAudio(recorder, {
    cfg,
    ctx,
    agentId: "main",
    agentDir: "/agent",
    provider: "optin",
    model: "voice",
  });
  return (overrides: Partial<Parameters<typeof resolveTurnAudio>[0]> = {}) =>
    resolveTurnAudio({
      userTurnTranscriptRecorder: recorder,
      provider: "optin",
      modelId: "voice",
      authProfileId: "optin:first",
      model: { api: "openai-responses" },
      ...overrides,
    });
}

it("keeps a permission to its turn, reply model, and first account", () => {
  const resolve = grant({ media: [clip] });
  expect(resolve()).toMatchObject({ send: [{ path: clip.path }], transcribe: [] });
  expect(resolve({ authProfileId: "optin:second" })).toBeUndefined();
  expect(resolve({ provider: "other" })).toBeUndefined();
  expect(resolve({ modelId: "other" })).toBeUndefined();
  expect(resolve({ model: { api: "openai-completions" } })).toBeUndefined();
  expect(resolve({ userTurnTranscriptRecorder: {} as UserTurnTranscriptRecorder })).toBeUndefined();
});

it("asks for a transcript wherever a skipped one cannot be replaced by the recording", () => {
  const resolve = grant({ media: [clip] }, config("original"));
  const transcribe = [{ path: clip.path }];
  expect(resolve()).toMatchObject({ send: [{ path: clip.path }], transcribe });
  expect(resolve({ authProfileId: "optin:second" })).toMatchObject({ send: [], transcribe });
  expect(resolve({ modelId: "other" })).toMatchObject({ send: [], transcribe });
});

it.each([
  { name: "a quoted note", media: [{ ...clip, source: "quote" as const }] },
  { name: "an existing recording or upload", media: [{ ...clip, nativeAudio: true as const }] },
  { name: "a suppressed attachment", media: [{ ...clip, hydrationSuppressed: true }] },
  { name: "another audio format", media: [{ path: "/inbound/a.wav", contentType: "audio/wav" }] },
])("grants nothing for $name", ({ media }) => {
  expect(grant({ media })()).toBeUndefined();
});

it.each([
  { name: "marks the attachment", ctx: { media: [{ ...clip, transcribed: true }] } },
  { name: "names no attachment", ctx: { media: [clip], Transcript: "spoken words" } },
])("adds no recording in original mode when a transcript $name", ({ ctx }) => {
  expect(grant(ctx, config("original"))()).toBeUndefined();
});

it("grants nothing without the operator's model opt-in", () => {
  const cfg = config();
  delete cfg.models!.providers!.optin!.models[0]!.mediaInput;
  expect(grant({ media: [clip] }, cfg)()).toBeUndefined();
});

it.each([
  { name: "the accepted destination", sent: 1 },
  { name: "another endpoint", baseUrl: "https://moved.example/v1", sent: 0 },
  { name: "another account profile", authProfileId: "optin:second", sent: 0 },
  { name: "an endpoint config never named", configured: false, sent: 0 },
])("decides whether the original leaves for $name", async (change) => {
  const approved = "https://approved.example/v1";
  const cfg = config("original");
  cfg.models!.providers!.optin!.baseUrl = change.configured === false ? "" : approved;
  const recorder = {
    message: { __openclaw: {} },
    isBlocked: () => false,
  } as unknown as UserTurnTranscriptRecorder;
  grantTurnAudio(recorder, {
    cfg,
    ctx: { media: [clip] },
    agentId: "main",
    agentDir: "/agent",
    provider: "optin",
    model: "voice",
  });
  const audio = await resolveApprovedTurnAudio(
    {
      userTurnTranscriptRecorder: recorder,
      provider: "optin",
      modelId: "voice",
      authProfileId: change.authProfileId,
      model: { api: "openai-responses", baseUrl: change.baseUrl ?? approved },
      config: cfg,
    } as Parameters<typeof resolveApprovedTurnAudio>[0],
    "main",
  );
  expect(audio?.send).toHaveLength(change.sent);
  // A withheld original never drops the words.
  expect(audio?.transcribe).toHaveLength(1);
});
