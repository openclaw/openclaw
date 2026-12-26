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
