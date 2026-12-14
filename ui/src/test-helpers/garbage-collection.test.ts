// @vitest-environment node
import { expect, it } from "vitest";
import { collectGarbageUntilCollected } from "./garbage-collection.ts";

function retainedMediaFixture() {
  const media = { type: "image", url: "media://inbound/held.png" };
  const content = [media];
  const message = { content };
  const reader = { anchor: "reader" };
  const holder: { media: object | null; reader: object } = { media, reader };
  return {
    holder,
    targets: [new WeakRef(message), new WeakRef(content), new WeakRef(media)],
    reader: new WeakRef(reader),
  };
}

it("requires every retired target to collect while preserving a live reader", async () => {
  const { holder, targets, reader } = retainedMediaFixture();
  expect(await collectGarbageUntilCollected(targets)).toBe(false);
  expect(targets[0]!.deref()).toBeUndefined();
  expect(targets[1]!.deref()).toBeUndefined();
  expect(targets[2]!.deref()).toBe(holder.media);
  expect(reader.deref()).toBe(holder.reader);

  holder.media = null;
  expect(await collectGarbageUntilCollected(targets)).toBe(true);
  expect(targets.every((target) => target.deref() === undefined)).toBe(true);
  expect(reader.deref()).toBe(holder.reader);
});
