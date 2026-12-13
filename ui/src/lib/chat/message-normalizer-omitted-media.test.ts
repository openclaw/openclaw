// @vitest-environment node
// Control UI tests cover omitted historical media normalization.
import { describe, expect, it } from "vitest";
import { normalizeMessage } from "./message-normalizer.ts";

function historicalImage(fields: Record<string, unknown>) {
  return normalizeMessage({ role: "user", content: [{ type: "image", omitted: true, ...fields }] })
    .content;
}

describe("message-normalizer omitted historical media", () => {
  it("preserves omitted historical images as non-recoverable media placeholders", () => {
    expect(historicalImage({ bytes: 12 * 1024 })).toEqual([
      {
        type: "omitted_media",
        media: {
          kind: "image",
          sizeBytes: 12 * 1024,
        },
      },
    ]);
  });

  it.each([
    ["missing", undefined],
    ["negative", -1],
    ["NaN", Number.NaN],
    ["string", "12288"],
  ])(
    "omits %s byte metadata without dropping the historical image placeholder",
    (_label, bytes) => {
      expect(historicalImage(bytes === undefined ? {} : { bytes })).toEqual([
        {
          type: "omitted_media",
          media: { kind: "image" },
        },
      ]);
    },
  );

  it("does not treat ordinary image blocks as omitted media", () => {
    expect(historicalImage({ omitted: false, bytes: 12 * 1024 })).not.toContainEqual(
      expect.objectContaining({ type: "omitted_media" }),
    );
  });

  it("does not add an omitted-media placeholder when a renderable URL remains", () => {
    expect(
      historicalImage({ bytes: 12 * 1024, url: "https://files.example/history-image.png" }),
    ).not.toContainEqual(expect.objectContaining({ type: "omitted_media" }));
  });
});
