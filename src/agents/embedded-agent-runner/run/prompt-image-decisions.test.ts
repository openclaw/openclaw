import { expect, it } from "vitest";
import { omitMessageImages } from "../../../../packages/agent-core/src/harness/session/image-omission.js";
import type { UserMessage } from "../../../llm/types.js";
import { readAttachedImageBytes, resolvePromptImageDecisions } from "./prompt-image-decisions.js";

it("recomputes the least recently used session while retaining a touched session", async () => {
  const resolve = (session: string, failedMediaCount = 0) =>
    resolvePromptImageDecisions({
      sessionKey: `eviction-test/${session}`,
      message: { role: "user", content: "inspect", timestamp: 1 },
      messageIndex: 0,
      media: [{ url: "media://inbound/image.png", contentType: "image/png" }],
      existingImages: [],
      load: async () => ({ images: [], imageFactIndexes: [], failedMediaCount }),
    });

  await resolve("touched", 1);
  await resolve("oldest", 1);
  for (let index = 0; index < 998; index++) {
    await resolve(`filler-${index}`);
  }
  await resolve("touched");
  await resolve("new");

  expect((await resolve("touched")).failedMediaCount).toBe(1);
  expect((await resolve("oldest")).failedMediaCount).toBe(0);
});

it("reports no failed photo after an attached photo was left out", async () => {
  const media = [{ path: "/photos/1.jpg", contentType: "image/jpeg" }];
  const sessionKey = "omitted-photo-test";
  const message = {
    role: "user",
    content: "look",
    timestamp: 1,
    __openclaw: { media },
  } as UserMessage;
  const image = { type: "image" as const, data: "A".repeat(100), mimeType: "image/jpeg" };
  const resolve = (
    current: UserMessage,
    images: (typeof image)[],
    existingImages: (typeof image)[] = [],
  ) =>
    resolvePromptImageDecisions({
      sessionKey,
      message: current,
      messageIndex: 0,
      media,
      existingImages,
      load: async () => ({ images, imageFactIndexes: images.map(() => 0), failedMediaCount: 0 }),
    });

  await resolve(message, [image], [image]);
  expect(readAttachedImageBytes(sessionKey, message)).toBe(0);
  await resolve(message, [image]);
  expect(readAttachedImageBytes(sessionKey, structuredClone(message))).toBe(100);

  const omitted = omitMessageImages(message, { id: "photo", mediaFactIndexes: [0] }) as UserMessage;
  expect(omitted.content).toEqual([
    { type: "text", text: "look" },
    { type: "text", text: "[image omitted, message photo]" },
  ]);
  expect(omitMessageImages(omitted, { id: "photo", mediaFactIndexes: [0] })).toBe(omitted);
  expect((await resolve(omitted, [])).failedMediaCount).toBe(0);
});
