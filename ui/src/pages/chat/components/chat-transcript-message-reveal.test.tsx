/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it } from "vitest";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { stubAnimationFrames } from "../chat-view.test-helpers.ts";
import { mountTestTranscript } from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  type TestContentRow,
} from "./chat-transcript.test-support.ts";

let flushFrames: () => void;
beforeEach(() => {
  installTranscriptDomMocks();
  flushFrames = stubAnimationFrames();
});
afterEach(resetTranscriptTestDom);

async function commitLayout() {
  flush();
  await Promise.resolve();
  flushFrames();
  flush();
}

const rowMap = (...keys: string[]) => new Map(keys.map((key) => [key, key]));

it.each(["none", "wheel", "touch", "disconnect", "new reveal"] as const)(
  "reveals a reply target that arrives later unless interrupted by %s",
  async (interruption) => {
    const paneId = `reveal-${interruption}`;
    const transcript = createChatTranscript(() => paneId);
    const refs = transcript.renderSession(
      `agent:main:${paneId}`,
      (session) => session.messageElements,
    );
    const row = (key: string, ref = key): TestContentRow => ({
      kind: "content",
      key,
      content: <div ref={refs.forKey(ref)} class="chat-bubble" data-entry-id={key} />,
    });
    const rows = [row("first", "optimistic-first"), row("second")];
    const { container, session, renderRows } = await mountTestTranscript(
      paneId,
      [rows[1]!],
      transcript,
    );
    try {
      session.syncMessageRows(rowMap("first", "second"), new Map());
      expect(transcript.revealMessage("unknown")).toBe(false);
      expect(transcript.revealMessage("first")).toBe(true);
      expect(transcript.scrollToEnd({ source: "auto" })).toBe(false);
      await commitLayout();
      if (interruption === "wheel") {
        container.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      } else if (interruption === "touch") {
        container.dispatchEvent(new TouchEvent("touchstart"));
        container.dispatchEvent(new TouchEvent("touchmove"));
      } else if (interruption === "disconnect") {
        transcript.dispose();
      } else if (interruption === "new reveal") {
        expect(transcript.revealMessage("second")).toBe(true);
      }
      renderRows(rows);
      await commitLayout();
      await commitLayout();
      const marked = [...container.querySelectorAll(".chat-bubble--reply-target")];
      expect(marked.map((bubble) => bubble.getAttribute("data-entry-id"))).toEqual(
        interruption === "none" ? ["first"] : interruption === "new reveal" ? ["second"] : [],
      );
    } finally {
      transcript.dispose();
    }
  },
);
