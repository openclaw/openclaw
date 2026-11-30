import { expect, it } from "vitest";
import "../../../styles.css";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import "./chat-subagents-panel.css";
import { ChatSubagentsMobileList } from "./chat-subagents-mobile.tsx";

const seed = 0x6c06;
let state = seed;
const cases = [
  { glyph: "é", rest: " Field note" },
  { glyph: "🇧🇷", rest: " checklist" },
  { glyph: "👩🏽‍💻", rest: " report" },
  { glyph: "✈️", rest: " Audit logs" },
].map(({ glyph, rest }) => {
  // Every case puts the nominal compact cutoff inside a different kind of grapheme.
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return { glyph, rest, width: 320 + (state % 71) };
});

it.each(cases)(
  "shows the complete $glyph ending in a $width px compact row (seed 0x6c06)",
  ({ glyph, rest, width }) => {
    const suffix = glyph + rest;
    const title =
      "Review autumn municipal grant applications for NorthDistrictStormwaterSamplingSummary" +
      suffix;
    const { container } = mountSolid(() => (
      <ChatSubagentsMobileList
        running={[{ key: "review", title, status: "queued", statusLabel: "Queued" }]}
        finished={[]}
        runningLabel="Running"
        finishedLabel="Finished"
        noRunningLabel="No running work"
        finishedId="finished-reviews"
        finishedOpen={false}
        loading={false}
        onToggleFinished={() => {}}
        onOpen={() => {}}
        createStop={() => ({
          stopping: () => false,
          capture: () => async () => {},
          stop: async () => {},
        })}
      />
    ));
    container.style.width = width + "px";

    const name = container.querySelector(".chat-subagents-mobile__copy strong")!;
    expect(name.textContent).toBe(title);

    // Use the rendered text, not the production head/tail markup or splitting algorithm.
    const text = document.createTreeWalker(name, NodeFilter.SHOW_TEXT);
    let node: Node | undefined;
    for (let next = text.nextNode(); next; next = text.nextNode()) {
      if (next.textContent?.includes(suffix)) {
        node = next;
        break;
      }
    }
    if (!node) {
      throw new Error("The ending was split across text boxes: " + suffix);
    }
    const start = node.textContent!.indexOf(suffix);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + suffix.length);
    const bounds = range.getBoundingClientRect();
    expect(bounds.width).toBeGreaterThan(0);
    for (let box = node.parentElement; box && name.contains(box); box = box.parentElement) {
      if (box === name || getComputedStyle(box).overflowX !== "visible") {
        const { left, right } = box.getBoundingClientRect();
        expect(bounds.left, "the identifying ending is clipped on the left").toBeGreaterThanOrEqual(
          left - 1,
        );
        expect(bounds.right, "the identifying ending is clipped on the right").toBeLessThanOrEqual(
          right + 1,
        );
      }
    }
  },
);
