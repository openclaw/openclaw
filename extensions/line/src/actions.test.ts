import { expect, it } from "vitest";
import { messageAction, normalizeLineMessage, postbackAction, uriAction } from "./actions.js";

it("defaults message text to the full label while truncating its button", () => {
  expect(messageAction("This is a very long label text")).toEqual({
    type: "message",
    label: "This is a very long ",
    text: "This is a very long label text",
  });
});

it("truncates a URI label without changing its destination", () => {
  expect(uriAction("Click here to visit our website", "https://example.com")).toEqual({
    type: "uri",
    label: "Click here to visit ",
    uri: "https://example.com",
  });
});

it("preserves postback data and display text", () => {
  expect(postbackAction("Select", "action=select&item=1", "Selected item 1")).toMatchObject({
    type: "postback",
    label: "Select",
    data: "action=select&item=1",
    displayText: "Selected item 1",
  });
});

it.each(["👨‍👩‍👧‍👦", "e\u0301"])("counts each %s grapheme once in action text", (cluster) => {
  const label = cluster.repeat(20);
  const text = cluster.repeat(300);
  expect(messageAction(label, text)).toEqual({ type: "message", label, text });
  expect(uriAction(cluster.repeat(21), "https://example.com").label).toBe(label);
});

it("keeps imagemap labels within their UTF-16 limit", () => {
  const result = normalizeLineMessage({
    type: "imagemap",
    baseUrl: "https://example.com/map",
    altText: "Map",
    baseSize: { width: 1040, height: 1040 },
    actions: [
      {
        type: "message",
        label: "e\u0301".repeat(100),
        text: "Open",
        area: { x: 0, y: 0, width: 1040, height: 1040 },
      },
    ],
  });
  expect(result).toMatchObject({ actions: [{ label: "e\u0301".repeat(50) }] });
});
