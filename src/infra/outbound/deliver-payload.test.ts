import { expect, it } from "vitest";
import { stripInternalRuntimeScaffoldingFromPayload } from "./deliver-payload-normalize.js";
import { deliveryKindForPayload } from "./deliver-payload.js";

it("preserves own __proto__ payload data in serialized output after stripping scaffolding", () => {
  const payload = {
    text: "visible",
    channelData: {
      ["__proto__"]: { note: "<previous_response>hidden</previous_response>visible" },
    },
  };

  const projected = stripInternalRuntimeScaffoldingFromPayload(payload);

  expect(JSON.stringify(projected)).toBe(
    '{"text":"visible","channelData":{"__proto__":{"note":"visible"}}}',
  );
});

it.each([
  ["a marker on plain text", { text: "Orders", channelData: { marker: {} } }, "text"],
  ["channel content", { text: "Orders", channelData: { card: {} } }, "other"],
  [
    "a marker beside a presentation",
    { text: "Orders", channelData: { marker: {} }, presentation: { blocks: [] } },
    "other",
  ],
  [
    "a marker on a captioned file",
    { text: "Orders", channelData: { marker: {} }, mediaUrl: "file:///orders.pdf" },
    "media",
  ],
] as const)("classifies %s", (_name, payload, kind) => {
  const summary = {
    text: payload.text,
    mediaUrls: "mediaUrl" in payload ? [payload.mediaUrl] : [],
  };
  const isMarker = (channelData: Record<string, unknown>) => "marker" in channelData;
  expect(deliveryKindForPayload(payload, summary, isMarker)).toBe(kind);
  if (kind === "text") {
    expect(deliveryKindForPayload(payload, summary)).toBe("other");
  }
});
