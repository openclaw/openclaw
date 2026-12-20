import { expect, it } from "vitest";
import { STOPPED_PARTIAL_MODEL_TAG } from "../shared/transcript-only-openclaw-assistant.js";
import { publicSessionMessageText } from "./control-ui-public-session-message.js";

const abort = { aborted: true, origin: "rpc", runId: "run-1" };
const image = { type: "image", url: "/media/partial.png" };

it.each([
  {
    name: "a stopped text partial shows its streamed text only",
    row: {
      content: [
        { type: "text", text: "partial answer" },
        { type: "text", text: STOPPED_PARTIAL_MODEL_TAG },
      ],
      openclawDisplayContent: [{ type: "text", text: "partial answer" }],
      openclawAbort: abort,
    },
    expected: "partial answer",
  },
  {
    name: "a stopped media-only partial shows no text",
    row: {
      content: [{ type: "text", text: STOPPED_PARTIAL_MODEL_TAG }],
      openclawDisplayContent: [image],
      openclawAbort: abort,
    },
    expected: "",
  },
  {
    name: "a row without display content is unchanged",
    row: { content: [{ type: "text", text: `reply ${STOPPED_PARTIAL_MODEL_TAG}` }] },
    expected: `reply ${STOPPED_PARTIAL_MODEL_TAG}`,
  },
])("public share text: $name", ({ row, expected }) => {
  expect(publicSessionMessageText({ role: "assistant", ...row })).toBe(expected);
});

it.each(["**", "_", "`"])("keeps %s MEDIA examples only in user text", (marker) => {
  const example = `${marker}MEDIA:https://example.com/chart.png${marker}`;
  const content = `${example}\nMEDIA:./private/hidden.pdf`;
  expect(publicSessionMessageText({ role: "user", content })).toBe(example);
  expect(publicSessionMessageText({ role: "assistant", content })).toBe("");
});

it.each(["user", "assistant"])("still hides plain media paths within multiline %s text", (role) => {
  const content = "Use `example\nMEDIA:./private/hidden.pdf\nend`";
  expect(publicSessionMessageText({ role, content })).toBe("Use `example\nend`");
});

it("preserves a quoted multiline example after private attachments", () => {
  const example = "Use “`example\n**MEDIA:deliveries/example.mp4**\nend`”";
  const content = "MEDIA:/tmp/final `report image.png\nMEDIA:/tmp/clip.mp4\n" + example;
  expect(publicSessionMessageText({ role: "assistant", content })).toBe(example);
});
