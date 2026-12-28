import { expect, it } from "vitest";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { mediaModels } from "./media-config.test-support.js";
import { grantTurnAudio, resolveTurnAudio } from "./turn-audio.js";

const clip = { path: "/inbound/note.ogg", contentType: "audio/ogg; codecs=opus" };

function config(): OpenClawConfig {
  const models = mediaModels("optin", "voice", ["text", "audio"], { api: "openai-responses" });
  models.providers.optin!.models[0]!.mediaInput = { audio: { ogg: true } };
  return { models };
}

function grant(ctx: MsgContext, cfg = config()) {
  const recorder = {} as UserTurnTranscriptRecorder;
  grantTurnAudio(recorder, { cfg, ctx, provider: "optin", model: "voice" });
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
  expect(resolve()).toMatchObject([{ path: clip.path }]);
  expect(resolve({ authProfileId: "optin:second" })).toBeUndefined();
  expect(resolve({ provider: "other" })).toBeUndefined();
  expect(resolve({ modelId: "other" })).toBeUndefined();
  expect(resolve({ model: { api: "openai-completions" } })).toBeUndefined();
  expect(resolve({ userTurnTranscriptRecorder: {} as UserTurnTranscriptRecorder })).toBeUndefined();
});

it.each([
  { name: "a quoted note", media: [{ ...clip, source: "quote" as const }] },
  { name: "an existing recording or upload", media: [{ ...clip, nativeAudio: true as const }] },
  { name: "a suppressed attachment", media: [{ ...clip, hydrationSuppressed: true }] },
  { name: "another audio format", media: [{ path: "/inbound/a.wav", contentType: "audio/wav" }] },
])("grants nothing for $name", ({ media }) => {
  expect(grant({ media })()).toBeUndefined();
});

it("grants nothing without the operator's model opt-in", () => {
  const cfg = config();
  delete cfg.models!.providers!.optin!.models[0]!.mediaInput;
  expect(grant({ media: [clip] }, cfg)()).toBeUndefined();
});
