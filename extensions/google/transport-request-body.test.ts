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

it("can omit even a single current clip under retained image pressure", () => {
  const part = (mimeType: string, mib: number) => ({
    inlineData: { mimeType, data: "a".repeat(4 * Math.ceil((mib * 1024 * 1024) / 3)) },
  });
  const image = part("image/jpeg", 7);
  const clip = part("video/mp4", 8);
  const body = serializeGoogleRequest(
    {
      contents: [
        { role: "user", parts: [image] },
        { role: "user", parts: [clip] },
      ],
    } as never,
    [clip],
  );
  expect(image).toHaveProperty("inlineData");
  expect(clip).toEqual({ text: expect.stringContaining("video omitted") });
  expect(body.length).toBeLessThan(20_000_000);
});
