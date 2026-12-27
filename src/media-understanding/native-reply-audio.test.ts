import { expect, it } from "vitest";
import type { MsgContext } from "../auto-reply/templating.js";
import { promptAudioInput } from "../media/prompt-image-input.js";
import { applyMediaUnderstanding } from "./apply.js";
import { mediaModels } from "./media-config.test-support.js";

it.each([{ path: "clip.ogg" }, { url: "media://inbound/clip.ogg" }])(
  "routes an Ogg upload without forcing a recording: %o",
  async (ref) => {
    const models = mediaModels("compatible", "voice", ["text", "audio"], {
      api: "openai-responses",
    });
    models.providers.compatible!.models[0]!.mediaInput = { audio: { ogg: true } };
    const ctx: MsgContext = {
      Body: "listen",
      media: [{ ...ref, contentType: "audio/ogg; codecs=opus" }],
    };
    await applyMediaUnderstanding({
      ctx,
      cfg: { models },
      activeModel: { provider: "compatible", model: "voice" },
      providers: {},
    });
    expect(ctx.media?.[0]?.nativeAudio).toBe(true);
    expect(ctx.Transcript).toBeUndefined();
    expect(promptAudioInput({ media: ctx.media })).toEqual(ctx.media);
  },
);
