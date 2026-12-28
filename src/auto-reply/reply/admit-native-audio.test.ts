import { expect, it } from "vitest";
import { ORIGINAL_AUDIO_FACT } from "../../media/media-facts.js";
import { admitNativeAudio, admitQueuedAudio } from "./admit-native-audio.js";

const clip = {
  nativeAudio: true,
  audioUpload: true,
  audioTurnOnly: true,
  path: "voice.mp3",
} as const;
const direct = { ...clip, replyTarget: true };
const app = { nativeAudio: true } as const;
it("downgrades prepared audio on opt-out without changing unrelated slots", () => {
  for (const audio of [{ native: "off" }, { native: "all", scope: { default: "deny" } }] as const) {
    const result = admitNativeAudio([clip, app, direct], { tools: { media: { audio } } }, {});
    expect(result.map((f) => f.nativeAudio)).toEqual([undefined, true, undefined]);
    expect(result[0]?.path).toBe(clip.path);
    expect(result[1]).toBe(app);
  }
});
it("honors a switch to direct replies at admission", () => {
  const cfg = { tools: { media: { audio: { native: "quoted" as const } } } };
  expect(admitNativeAudio([clip, direct], cfg, {}).map((f) => f.nativeAudio)).toEqual([
    undefined,
    true,
  ]);
});

it("restores the original file rather than the temporary conversion on denial", () => {
  const original = { path: "/tmp/voice.ogg", contentType: "audio/ogg" };
  const converted = { ...clip, [ORIGINAL_AUDIO_FACT]: original };
  expect(
    admitNativeAudio([converted], { tools: { media: { audio: { native: "off" } } } }, {}),
  ).toEqual([original]);
});

it("projects only newly downgraded untranscribed files, once, after a queue edit", () => {
  const original = { path: "/tmp/voice.ogg", contentType: "audio/ogg" };
  const queued = {
    prompt: "edited",
    transcriptPrompt: "edited transcript",
    media: [
      { ...clip, [ORIGINAL_AUDIO_FACT]: original },
      {
        ...clip,
        [ORIGINAL_AUDIO_FACT]: { ...original, path: "/tmp/spoken.ogg", transcribed: true },
      },
      direct,
      { path: "/tmp/already-shown.png" },
    ],
  };
  const cfg = { tools: { media: { audio: { native: "quoted" as const } } } };
  admitQueuedAudio(queued, cfg, {});
  admitQueuedAudio(queued, cfg, {});
  expect(queued.prompt).toBe("[media attached: /tmp/voice.ogg (audio/ogg)]\nedited");
  expect(queued.transcriptPrompt).toBe(
    "[media attached: /tmp/voice.ogg (audio/ogg)]\nedited transcript",
  );
  expect(queued.media[2]).toBe(direct);
});
