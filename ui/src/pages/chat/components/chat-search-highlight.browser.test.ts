import { expect, it, onTestFinished, vi } from "vitest";
import "../../../styles/components.css";
import {
  handleMarkdownCodeBlockClick,
  renderMarkdownCodeBlock,
} from "../../../components/markdown-code-blocks.ts";
import { loadMarkdownMath } from "../../../components/markdown-math-element.ts";
import { toSanitizedMarkdownHtml } from "../../../components/markdown.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import { registerChatSearchTextBlock, watchChatSearchHighlight } from "./chat-search-highlight.ts";
import { publishTranscriptScroll } from "./chat-transcript-scroll-events.ts";
import { TranscriptSearchState } from "./chat-transcript-search-state.ts";

const CHAT_SEARCH_HIGHLIGHT = "openclaw-chat-search";

function watchSearch(root: HTMLElement): TranscriptSearchState {
  const search = new TranscriptSearchState();
  onTestFinished(watchChatSearchHighlight(root, search));
  search.toggle();
  return search;
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

it("publishes only the radical signs and the digits matched by Find", async () => {
  await loadMarkdownMath();
  const root = document.body.appendChild(document.createElement("section"));
  const search = watchSearch(root);
  const block = root.appendChild(document.createElement("div"));
  block.className = "chat-text";
  block.innerHTML = toSanitizedMarkdownHtml(
    String.raw`\(\sqrt[3]{8}+3\sqrt{2}3+23+\sqrt{\sqrt{\text{Reference signal}}}\)`,
  );
  const release = registerChatSearchTextBlock(block);
  onTestFinished(() => {
    search.close();
    release();
    root.remove();
  });
  const signs = () => [...block.querySelectorAll(".katex-html .mord.sqrt .hide-tail")];
  await expect.poll(() => signs().length).toBe(4);
  for (const [query, digits, expectedSigns] of [
    ["√", "", signs()],
    ["√8", "8", signs().slice(0, 1)],
    ["3√2", "32", signs().slice(1, 2)],
    ["23", "23", []],
  ] as const) {
    search.setQuery(compileTranscriptSearch(query));
    await nextFrame();
    const ranges = [...(CSS.highlights.get(CHAT_SEARCH_HIGHLIGHT) ?? [])].map((range) => {
      if (!(range instanceof Range)) {
        throw new TypeError("Expected a live DOM range");
      }
      return range;
    });
    expect(ranges.map((range) => range.toString()).join(""), query).toBe(digits);
    const signRanges = ranges.filter((range) => range.startContainer instanceof Element);
    expect(signRanges, query).toHaveLength(expectedSigns.length);
    expect(new Set(signRanges.map((range) => range.startContainer)), query).toEqual(
      new Set(expectedSigns),
    );
  }
});

it("updates changed text without replacing other blocks or panes and retires closed searches", async () => {
  const first = document.body.appendChild(document.createElement("section"));
  const second = document.body.appendChild(document.createElement("section"));
  const firstSearch = watchSearch(first);
  const secondSearch = watchSearch(second);
  const releases: (() => void)[] = [];
  const text = (root: Element, value: string) => {
    const block = root.appendChild(document.createElement("div"));
    block.className = "chat-text";
    block.textContent = value;
    releases.push(registerChatSearchTextBlock(block));
    return block;
  };
  const growing = text(first, "Needle one");
  const stable = text(first, "Needle two");
  const sibling = text(second, "Needle three");
  onTestFinished(() => {
    firstSearch.close();
    secondSearch.close();
    releases.forEach((release) => release());
    first.remove();
    second.remove();
    vi.restoreAllMocks();
  });
  const ranges = () => Array.from(CSS.highlights.get(CHAT_SEARCH_HIGHLIGHT) ?? []);
  const inBlock = (block: Element) =>
    ranges().filter((range) => block.contains(range.startContainer));
  firstSearch.setQuery(compileTranscriptSearch("needle"));
  secondSearch.setQuery(compileTranscriptSearch("needle"));
  await nextFrame();
  expect(ranges().map((range) => (range instanceof Range ? range.toString() : null))).toEqual([
    "Needle",
    "Needle",
    "Needle",
  ]);
  const registryEntry = CSS.highlights.get(CHAT_SEARCH_HIGHLIGHT);
  const stableRange = inBlock(stable)[0];
  const siblingRange = inBlock(sibling)[0];

  growing.firstChild!.textContent += " needle";
  await Promise.resolve();
  await nextFrame();
  expect(
    inBlock(growing).map((range) => (range instanceof Range ? range.toString() : null)),
  ).toEqual(["Needle", "needle"]);
  expect(inBlock(stable)[0]).toBe(stableRange);
  expect(inBlock(sibling)[0]).toBe(siblingRange);
  expect(CSS.highlights.get(CHAT_SEARCH_HIGHLIGHT)).toBe(registryEntry);

  const added = text(first, "Needle from older history");
  await Promise.resolve();
  await nextFrame();
  expect(inBlock(added).map((range) => (range instanceof Range ? range.toString() : null))).toEqual(
    ["Needle"],
  );
  first.prepend(added);
  await Promise.resolve();
  await nextFrame();
  expect(inBlock(added).map((range) => (range instanceof Range ? range.toString() : null))).toEqual(
    ["Needle"],
  );
  expect(inBlock(stable)[0]).toBe(stableRange);
  added.remove();
  await Promise.resolve();
  await nextFrame();
  expect(inBlock(added)).toEqual([]);
  second.append(added);
  await Promise.resolve();
  await nextFrame();
  expect(inBlock(added)).toHaveLength(1);
  first.append(added);
  await Promise.resolve();
  await nextFrame();
  expect(inBlock(added)).toHaveLength(1);

  firstSearch.close();
  expect(ranges()).toEqual([siblingRange]);
  secondSearch.close();
  expect(CSS.highlights.has(CHAT_SEARCH_HIGHLIGHT)).toBe(false);
});

it("targets the whole rendered phrase when an earlier copy is hidden", () => {
  const block = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => block.remove());
  block.innerHTML = "<p hidden>Deployment ready</p><p><b>Deployment</b> ready</p>";
  const match = compileTranscriptSearch("Deployment ready").highlightMatcher!.firstMatch(block);
  expect(match?.range.toString()).toBe("Deployment ready");
  expect(match?.range.getBoundingClientRect().height).toBeGreaterThan(0);
});

it("reveals a matching code block inside closed sections without expanding summary-only hits", async () => {
  const root = document.body.appendChild(document.createElement("section"));
  root.addEventListener("click", handleMarkdownCodeBlockClick);
  const search = watchSearch(root);
  const block = root.appendChild(document.createElement("div"));
  block.className = "chat-text";
  const lines = Array.from({ length: 12 }, (_, index) => `echo step${index}`);
  lines[9] = "echo RELEASE_CHECKPOINT";
  const code = renderMarkdownCodeBlock(lines.join("\n"), "bash", {
    codeBlockInteraction: "interactive",
  });
  block.innerHTML = `<details><summary>Notes</summary><details><summary>Steps</summary>${code}</details></details>
    <details><summary><b>RELEASE_CHECKPOINT</b></summary>Other notes</details>`;
  const release = registerChatSearchTextBlock(block);
  onTestFinished(() => {
    search.close();
    release();
    root.remove();
  });
  search.setQuery(compileTranscriptSearch("release_checkpoint"));
  await nextFrame();
  expect(Array.from(block.querySelectorAll("details"), (section) => section.open)).toEqual([
    true,
    true,
    false,
  ]);
  expect(block.querySelector(".code-block-wrapper")!.classList).toContain("is-expanded");
});

it("reveals JSON matches in the other view without switching a view that already matches", async () => {
  const root = document.body.appendChild(document.createElement("section"));
  root.addEventListener("click", handleMarkdownCodeBlockClick);
  const search = watchSearch(root);
  const block = root.appendChild(document.createElement("div"));
  block.className = "chat-text";
  block.innerHTML = renderMarkdownCodeBlock(
    '{"deployment":{"checks":{"status":"ready"}}}',
    "json",
    { codeBlockInteraction: "interactive" },
  );
  const release = registerChatSearchTextBlock(block);
  onTestFinished(() => {
    search.close();
    release();
    root.remove();
  });
  const selectedView = () =>
    block.querySelector<HTMLButtonElement>(".code-block-json-mode[aria-pressed='true']")!.dataset
      .jsonMode;
  for (const [query, view] of [
    ["ready", "tree"],
    ['"status":"ready"', "raw"],
    ["ready", "raw"],
    ['"status": "ready"', "tree"],
  ] as const) {
    search.setQuery(compileTranscriptSearch(query));
    await nextFrame();
    expect(selectedView()).toBe(view);
    const match = compileTranscriptSearch(query).highlightMatcher!.firstMatch(block)!;
    expect(match.range.toString()).toBe(query);
    expect(match.range.getBoundingClientRect().height).toBeGreaterThan(0);
  }
});

it("cancels a queued text refresh when a query changes and search closes before the frame", async () => {
  const root = document.body.appendChild(document.createElement("section"));
  const search = watchSearch(root);
  const block = root.appendChild(document.createElement("div"));
  block.className = "chat-text";
  block.textContent = "Needle";
  const release = registerChatSearchTextBlock(block);
  onTestFinished(() => {
    search.close();
    release();
    root.remove();
    vi.restoreAllMocks();
  });
  search.setQuery(compileTranscriptSearch("needle"));
  await nextFrame();
  block.firstChild!.textContent += " changed";
  await Promise.resolve();
  search.setQuery(compileTranscriptSearch("changed"));
  search.close();
  const read = vi.spyOn(document, "createTreeWalker");
  const range = vi.spyOn(document, "createRange");
  await nextFrame();
  expect(read).not.toHaveBeenCalled();
  expect(range).not.toHaveBeenCalled();
  expect(CSS.highlights.has(CHAT_SEARCH_HIGHLIGHT)).toBe(false);
});

it("materializes matches as their text enters the viewport without searching it again", async () => {
  const root = document.body.appendChild(document.createElement("section"));
  root.style.cssText = "position:fixed;top:0;left:0;width:300px;height:40px;overflow:auto";
  const search = watchSearch(root);
  const first = root.appendChild(document.createElement("div"));
  first.className = "chat-text";
  first.textContent = "Needle at the beginning";
  const last = root.appendChild(document.createElement("div"));
  last.className = "chat-text";
  last.style.marginTop = "200px";
  last.textContent = "Needle at the end";
  const releaseFirst = registerChatSearchTextBlock(first);
  const releaseLast = registerChatSearchTextBlock(last);
  onTestFinished(() => {
    search.close();
    releaseFirst();
    releaseLast();
    root.remove();
    vi.restoreAllMocks();
  });
  const highlightedNodes = () =>
    Array.from(CSS.highlights.get(CHAT_SEARCH_HIGHLIGHT) ?? [], (range) => range.startContainer);
  search.setQuery(compileTranscriptSearch("needle"));
  await nextFrame();
  expect(highlightedNodes()).toEqual([first.firstChild]);
  const read = vi.spyOn(document, "createTreeWalker");
  root.scrollTop = root.scrollHeight;
  publishTranscriptScroll(root, {
    type: "offset",
    delta: root.scrollTop,
    scrolling: false,
    touching: false,
    programmatic: true,
  });
  await nextFrame();
  expect(highlightedNodes()).toEqual([last.firstChild]);
  expect(read).not.toHaveBeenCalled();
  search.close();
  const geometry = vi.spyOn(Range.prototype, "getBoundingClientRect");
  root.scrollTop = 0;
  publishTranscriptScroll(root, {
    type: "offset",
    delta: -200,
    scrolling: false,
    touching: false,
    programmatic: true,
  });
  document.fonts.dispatchEvent(new Event("loadingdone"));
  last.style.marginTop = "100px";
  await nextFrame();
  expect(geometry).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(highlightedNodes()).toEqual([]);
});
