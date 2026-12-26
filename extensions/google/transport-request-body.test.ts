import { expect, it } from "vitest";
import { serializeGoogleRequest } from "./transport-request-body.js";

it("drops the oldest video first when the encoded request is too large", () => {
  const slot = (name: string): Record<string, unknown> => ({
    inlineData: { mimeType: "video/mp4", data: name.repeat(11_000_000) },
  });
  const [older, current] = [slot("a"), slot("b")];
  const body = serializeGoogleRequest(
    {
      contents: [
        { role: "user", parts: [older] },
        { role: "user", parts: [current] },
      ],
    } as never,
    [older, current],
  );
  expect(older).toEqual({ text: expect.stringContaining("video omitted") });
  expect(current).toHaveProperty("inlineData");
  expect(body.length).toBeLessThan(20_000_000);
});

it.each([
  { name: "drops replayed audio before the current video", replayed: true },
  { name: "drops the video when the audio is part of the current message", replayed: false },
])("$name", ({ replayed }) => {
  const part = (mimeType: string, bytes: number): Record<string, unknown> => ({
    inlineData: { mimeType, data: "a".repeat(bytes) },
  });
  const audio = part("audio/wav", 5_600_000);
  const video = part("video/mp4", 16_800_000);
  const body = serializeGoogleRequest(
    {
      contents: [
        { role: "user", parts: [audio] },
        { role: "user", parts: [video] },
      ],
    } as never,
    [video],
    new WeakSet(replayed ? [audio] : []),
  );
  expect("inlineData" in video).toBe(replayed);
  expect("inlineData" in audio).toBe(!replayed);
  expect(body.length).toBeLessThan(20_000_000);
});

it("keeps replayed audio that fits once the video is dropped", () => {
  const part = (mimeType: string, bytes: number): Record<string, unknown> => ({
    inlineData: { mimeType, data: "a".repeat(bytes) },
  });
  const replayed = part("audio/wav", 2_800_000);
  const recording = part("audio/wav", 4_200_000);
  const video = part("video/mp4", 16_800_000);
  serializeGoogleRequest(
    {
      contents: [
        { role: "user", parts: [replayed] },
        { role: "user", parts: [recording, video] },
      ],
    } as never,
    [video],
    new WeakSet([replayed]),
  );
  expect(replayed).toHaveProperty("inlineData");
  expect(recording).toHaveProperty("inlineData");
  expect(video).toEqual({ text: expect.stringContaining("video omitted") });
});

it("drops replayed audio before either of two current videos", () => {
  const part = (mimeType: string, bytes: number): Record<string, unknown> => ({
    inlineData: { mimeType, data: "a".repeat(bytes) },
  });
  const replayed = part("audio/wav", 5_600_000);
  const videos = [part("video/mp4", 8_400_000), part("video/mp4", 8_400_000)];
  serializeGoogleRequest(
    {
      contents: [
        { role: "user", parts: [replayed] },
        { role: "user", parts: videos },
      ],
    } as never,
    videos,
    new WeakSet([replayed]),
  );
  expect(videos.every((video) => "inlineData" in video)).toBe(true);
  expect(replayed).toEqual({ text: expect.stringContaining("audio omitted") });
});

it("does not prefer an old video over a replayed recording", () => {
  const part = (mimeType: string, bytes: number): Record<string, unknown> => ({
    inlineData: { mimeType, data: "a".repeat(bytes) },
  });
  const video = part("video/mp4", 16_800_000);
  const replayed = part("audio/wav", 5_600_000);
  serializeGoogleRequest(
    {
      contents: [
        { role: "user", parts: [video] },
        { role: "user", parts: [replayed] },
        { role: "user", parts: [{ text: "and now?" }] },
      ],
    } as never,
    [video],
    new WeakSet([replayed]),
  );
  expect(video).toEqual({ text: expect.stringContaining("video omitted") });
  expect(replayed).toHaveProperty("inlineData");
});
