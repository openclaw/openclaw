// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from "vitest";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import { registerChatSearchTextBlock, watchChatSearchHighlight } from "./chat-search-highlight.ts";
import { TranscriptSearchState } from "./chat-transcript-search-state.ts";

const CHAT_SEARCH_HIGHLIGHT = "openclaw-chat-search";

function installHighlightPolyfill() {
  const map = new Map<string, Set<AbstractRange>>();
  class MockHighlight extends Set<AbstractRange> {}
  vi.stubGlobal("Highlight", MockHighlight);
  vi.stubGlobal("CSS", { highlights: map });
  return map;
}

function makeRect(top: number, bottom: number, left = 0, right = 400): DOMRect {
  return {
    top,
    bottom,
    left,
    right,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

it("auto-expands a collapsed code block when a Find match is hidden below the preview fold (#212353)", async () => {
  const highlights = installHighlightPolyfill();
  const root = document.body.appendChild(document.createElement("section"));
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(makeRect(0, 600));

  const block = root.appendChild(document.createElement("div"));
  block.className = "chat-text";

  const wrapper = block.appendChild(document.createElement("div"));
  wrapper.className = "code-block-wrapper is-collapsible";

  const viewport = wrapper.appendChild(document.createElement("div"));
  viewport.className = "code-block-viewport";
  vi.spyOn(viewport, "getBoundingClientRect").mockImplementation(() =>
    wrapper.classList.contains("is-expanded") ? makeRect(0, 300) : makeRect(0, 120),
  );

  const pre = viewport.appendChild(document.createElement("pre"));
  const code = pre.appendChild(document.createElement("code"));
  const codeText = document.createTextNode(
    "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nRELEASE_CHECKPOINT\nline11\nline12",
  );
  code.appendChild(codeText);

  const expandButton = wrapper.appendChild(document.createElement("button"));
  expandButton.className = "code-block-expand";
  expandButton.setAttribute("aria-expanded", "false");

  // Also add a manually pre-expanded code block to verify closing search preserves it.
  const manualWrapper = block.appendChild(document.createElement("div"));
  manualWrapper.className = "code-block-wrapper is-collapsible is-expanded";
  const manualExpand = manualWrapper.appendChild(document.createElement("button"));
  manualExpand.className = "code-block-expand";
  manualExpand.setAttribute("aria-expanded", "true");

  // Simulate layout geometry: the first 7 lines fit in y=[0, 120], while line 10
  // ("RELEASE_CHECKPOINT") sits at y=[180, 200] (clipped until wrapper.is-expanded).
  const matchStart = codeText.data.indexOf("RELEASE_CHECKPOINT");
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    if (this.startContainer !== codeText) {
      return makeRect(0, 20);
    }
    if (this.startOffset >= matchStart) {
      return makeRect(180, 200);
    }
    if (this.endOffset <= matchStart) {
      return makeRect(0, 110);
    }
    return makeRect(0, 200);
  });

  const release = registerChatSearchTextBlock(block);
  const search = new TranscriptSearchState();
  const stopWatch = watchChatSearchHighlight(root, search);
  onTestFinished(() => {
    search.close();
    stopWatch();
    release();
    root.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  search.toggle();
  search.setQuery(compileTranscriptSearch("RELEASE_CHECKPOINT"));
  await nextFrame();

  expect(wrapper.classList.contains("is-expanded")).toBe(true);
  expect(expandButton.getAttribute("aria-expanded")).toBe("true");
  const highlighted = Array.from(highlights.get(CHAT_SEARCH_HIGHLIGHT) ?? [], (r) => r.toString());
  expect(highlighted).toEqual(["RELEASE_CHECKPOINT"]);

  // Closing Find collapses auto-expanded blocks back while keeping manually expanded ones open.
  search.close();
  expect(wrapper.classList.contains("is-expanded")).toBe(false);
  expect(expandButton.getAttribute("aria-expanded")).toBe("false");
  expect(manualWrapper.classList.contains("is-expanded")).toBe(true);
});
