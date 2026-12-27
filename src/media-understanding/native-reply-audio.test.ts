import { expect, it } from "vitest";
import type { MsgContext } from "../auto-reply/templating.js";
import { applyMediaUnderstanding } from "./apply.js";
import { mediaModels } from "./media-config.test-support.js";

it("routes a local Ogg attachment to an opted-in audio reply model without transcription", async () => {
  const models = mediaModels("compatible", "voice", ["text", "audio"], { api: "openai-responses" });
  models.providers.compatible!.models[0]!.mediaInput = { audio: { ogg: true } };
  const ctx: MsgContext = {
    Body: "listen",
    media: [{ path: "clip.ogg", contentType: "audio/ogg; codecs=opus" }],
  };
  await applyMediaUnderstanding({
    ctx,
    cfg: { models },
    activeModel: { provider: "compatible", model: "voice" },
    providers: {},
  });
  expect(ctx.media?.[0]?.nativeAudio).toBe(true);
  expect(ctx.Transcript).toBeUndefined();
});
