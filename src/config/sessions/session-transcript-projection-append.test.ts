import { expect, it } from "vitest";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { extractTranscriptIndexEntry } from "./session-transcript-projection-append.js";

const abort = { aborted: true, origin: "rpc", runId: "run-1" };

it.each([
  {
    name: "a stopped text partial indexes its streamed text only",
    message: {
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
    name: "a stopped media-only partial is not indexed",
    message: {
      content: [{ type: "text", text: STOPPED_PARTIAL_MODEL_TAG }],
      openclawDisplayContent: [{ type: "image", url: "/media/partial.png" }],
      openclawAbort: abort,
    },
    expected: undefined,
  },
  {
    name: "a row without display content is unchanged",
    message: { content: [{ type: "text", text: `reply ${STOPPED_PARTIAL_MODEL_TAG}` }] },
    expected: `reply ${STOPPED_PARTIAL_MODEL_TAG}`,
  },
])("search index: $name", ({ message, expected }) => {
  const entry = extractTranscriptIndexEntry(
    { type: "message", id: "event-1", message: { role: "assistant", ...message } },
    1,
  );
  expect(entry?.text).toBe(expected);
});

it.each([
  {
    name: "an audio-only user message indexes its saved caption",
    message: {
      content: "",
      __openclaw: { media: [{ audioCaption: "quartz bluejay lantern" }] },
    },
    expected: "quartz bluejay lantern",
  },
  {
    name: "typed text and a different audio caption are both indexed",
    message: {
      content: "typed words",
      __openclaw: { media: [{ audioCaption: "spoken words" }] },
    },
    expected: "typed words\nspoken words",
  },
  {
    name: "a caption identical to the typed text is not indexed twice",
    message: {
      content: "same words",
      __openclaw: { media: [{ audioCaption: "same words" }] },
    },
    expected: "same words",
  },
])("search index: $name", ({ message, expected }) => {
  const entry = extractTranscriptIndexEntry(
    { type: "message", id: "event-1", message: { role: "user", ...message } },
    1,
  );
  expect(entry?.text).toBe(expected);
});
