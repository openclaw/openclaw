import { expect, it } from "vitest";
import { admitNativeAudio } from "./admit-native-audio.js";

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
