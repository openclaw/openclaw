/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { stubAnimationFrames } from "../chat-view.test-helpers.ts";
import { mountTestTranscript, render } from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import {
  contentRows,
  emitTranscriptResize,
  setTranscriptViewport,
} from "./chat-transcript-fixture.test-support.tsx";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { ChatSessionVirtualizerHost } from "./chat-transcript-virtualizer-host.ts";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  mockScrolledRects,
  resetTranscriptTestDom,
  requireElement,
  transcriptDomState,
  transcriptSize,
  type TestContentRow,
} from "./chat-transcript.test-support.ts";

function scrollReader(container: HTMLElement, top: number) {
  container.scrollTop = top;
  container.dispatchEvent(new Event("scroll"));
}

function mockScroll(container: HTMLElement) {
  return (container.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === "object" && options.top !== undefined) {
      container.scrollTop = options.top;
    }
  }));
}

const mounted: ReturnType<typeof createChatTranscript>[] = [];
async function mountFollow(
  id: string,
  count = 40,
  options?: Parameters<typeof createChatTranscript>[1],
  ownerId = id,
) {
  const rows = contentRows(count);
  const transcript = createChatTranscript(() => ownerId, options);
  const fixture = await mountTestTranscript(id, rows, transcript);
  mounted.push(fixture.transcript);
  return { ...fixture, rows };
}
beforeEach(installTranscriptDomMocks);
afterEach(() => {
  mounted.splice(0).forEach((transcript) => transcript.dispose());
  vi.useRealTimers();
  resetTranscriptTestDom();
});

it("remeasures skipped rows when automatic follow replaces smooth scrolling", async () => {
  const flushFrames = stubAnimationFrames();
  transcriptDomState.measuredRowHeight = 120;
  const { container, transcript, renderRows, rows } = await mountFollow("follow-remeasure");
  setTranscriptViewport(container, 4800);
  scrollReader(container, 2400);
  renderRows(rows);
  await flushDeferredRowPrune();
  renderRows(rows);
  const row = requireElement(container, ".chat-virtual-row");
  const before = transcriptSize(container);
  container.scrollTo = vi.fn();
  transcript.scrollToEnd({ source: "auto", behavior: "smooth" });
  row.style.height = "180px";
  emitTranscriptResize(row, 800, 180);
  renderRows(rows);
  expect(transcriptSize(container)).toBe(before);

  transcript.scrollToEnd({ source: "auto", behavior: "auto" });
  flushFrames();
  renderRows(rows);
  expect(transcriptSize(container)).toBe(before + 60);
});

it.each([
  [0, true, false],
  [8, true, false],
  [0, false, false],
  [0, true, true],
] as const)(
  "follows typing growth only from the resting end (distance=%s, follow=%s, pending=%s)",
  async (distance, followEnabled, nativePending) => {
    const flushFrames = stubAnimationFrames();
    const { container, renderRows, rows } = await mountFollow(
      `typing-distance-${distance}`,
      12,
      { canFollowEnd: () => followEnabled },
      `typing-distance-${distance}-${followEnabled}`,
    );
    const padding = nativePending ? 88 : 84;
    let scrollHeight = transcriptSize(container) + padding;
    setTranscriptViewport(container, () => scrollHeight);
    emitTranscriptResize(container, 800, 600);
    scrollReader(container, 0);
    renderRows(rows);
    await flushDeferredRowPrune();
    renderRows(rows);
    flushFrames();
    const total = transcriptSize(container);
    scrollHeight = total + padding;
    scrollReader(container, container.scrollHeight - container.clientHeight - distance);
    if (nativePending) {
      container.scrollTop -= 100;
    }
    const readerOffset = container.scrollTop;
    const scrollTo = mockScroll(container);
    renderRows([...rows, { kind: "content", key: "presence:typing", content: <div>Typing</div> }]);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(container.scrollTop).toBe(readerOffset);
    scrollHeight += 100;
    flushFrames();
    await Promise.resolve();
    for (const row of container.querySelectorAll(".chat-virtual-row")) {
      emitTranscriptResize(row, 800, transcriptDomState.measuredRowHeight);
    }
    await Promise.resolve();
    flushFrames();
    await Promise.resolve();
    flushFrames();
    expect(container.scrollTop).toBe(
      distance === 0 && followEnabled && !nativePending ? readerOffset + 100 : readerOffset,
    );
    if (nativePending) {
      container.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      expect(scrollTo).not.toHaveBeenCalled();
      scrollReader(container, container.scrollTop - 100);
      scrollTo.mockClear();
      setTranscriptViewport(container, total + 188);
      flushFrames();
      expect(scrollTo).not.toHaveBeenCalled();
      expect(container.scrollTop).toBe(readerOffset - 100);
    }
  },
);

function userEntryProjection(keys: readonly string[]) {
  return keys.map((key) => ({
    kind: "group" as const,
    key,
    role: "user" as const,
    messages: [{ key, message: { role: "user", content: key } }],
    timestamp: 1,
    isStreaming: false,
  }));
}

async function mountAnnouncedTranscript(
  paneId: string,
  initialRows: readonly TestContentRow[],
  options?: Parameters<typeof createChatTranscript>[1],
) {
  mockScrolledRects(120);
  const transcript = createChatTranscript(() => paneId, options);
  mounted.push(transcript);
  const container = document.body.appendChild(document.createElement("div"));
  Object.defineProperties(container, {
    clientHeight: { configurable: true, value: 600 },
    scrollHeight: {
      configurable: true,
      get: () =>
        Number.parseFloat(
          container.querySelector<HTMLElement>(".chat-thread-inner")?.style.height ?? "0",
        ) || 0,
    },
  });
  container.scrollTo = (opts?: ScrollToOptions | number) => {
    if (typeof opts === "object") {
      const maximum = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTop = Math.max(0, Math.min(opts.top ?? container.scrollTop, maximum));
    }
  };
  let currentRows = initialRows;
  let host!: ChatSessionVirtualizerHost;
  const rowContent = (row: TranscriptRow) => (row.kind === "content" ? row.content : null);
  const renderAnnounced = (rows: readonly TestContentRow[]) => {
    currentRows = rows;
    host = transcript.renderSession(
      `agent:main:${paneId}`,
      (session) => session,
    ) as ChatSessionVirtualizerHost;
    const keys = rows.map((row) => row.key);
    host.entryAnimations.project(userEntryProjection(keys));
    host.syncMessageRows(
      new Map(keys.map((key) => [key, key])),
      new Map(keys.map((key) => [key, key])),
    );
    render(host.render(rows, rowContent, null, true), container);
    transcript.update();
    flush();
  };
  let renderQueued = false;
  let active = true;
  const unsubscribe = transcript.subscribe(() => {
    if (!renderQueued) {
      renderQueued = true;
      queueMicrotask(() => {
        renderQueued = false;
        if (active) {
          renderAnnounced(currentRows);
        }
      });
    }
  });
  const originalDispose = transcript.dispose.bind(transcript);
  transcript.dispose = () => {
    active = false;
    unsubscribe();
    render(null, container);
    container.remove();
    originalDispose();
  };
  transcript.start();
  renderAnnounced(initialRows);
  await flushDeferredRowPrune();
  for (let i = 0; i < 6 && host.initialRange.pending; i++) {
    host.initialRange.finish();
    renderAnnounced(currentRows);
    await Promise.resolve();
  }
  emitTranscriptResize(container, 800, 600);
  renderAnnounced(initialRows);
  return { container, transcript, host, renderAnnounced };
}

it.each([
  { distance: 60, expectsFloor: true },
  { distance: 200, expectsFloor: false },
] as const)(
  "uses the shared 120 px near-end boundary for send floor activation (distance=$distance)",
  async ({ distance, expectsFloor }) => {
    const flushFrames = stubAnimationFrames();
    transcriptDomState.measuredRowHeight = 120;
    const rows = contentRows(8);
    const { container, host, renderAnnounced } = await mountAnnouncedTranscript(
      `send-floor-distance-${distance}`,
      rows,
      { canFollowEnd: () => false },
    );
    flushFrames();
    await Promise.resolve();

    const baseHeight = transcriptSize(container);
    const initialTop = baseHeight - 600 - distance;
    scrollReader(container, initialTop);

    const nextKey = "row:sent-follow-up";
    const nextRows: TestContentRow[] = [
      ...rows,
      { kind: "content", key: nextKey, content: <div>Follow-up prompt</div> },
    ];
    renderAnnounced(nextRows);
    flushFrames();

    const paddingEnd = host.virtualizer.options.paddingEnd ?? 0;
    if (expectsFloor) {
      expect(paddingEnd).toBeGreaterThan(0);
    } else {
      expect(paddingEnd).toBe(0);
      expect(container.scrollTop).toBe(initialTop);
    }
  },
);

it.each(["message", "message-offset"] as const)(
  "keeps send floor corrections out of explicit %s navigation during late row growth",
  async (commandTarget) => {
    const flushFrames = stubAnimationFrames();
    transcriptDomState.measuredRowHeight = 120;
    const paneId = `send-floor-nav-${commandTarget}`;
    const makeRow = (key: string): TestContentRow => ({
      kind: "content",
      key,
      content: (
        <div class="chat-bubble" data-entry-id={key} data-message-id={key}>
          {key}
        </div>
      ),
    });
    const initialRows = Array.from({ length: 8 }, (_, index) => makeRow(`msg-${index}`));
    const { container, transcript, host, renderAnnounced } = await mountAnnouncedTranscript(
      paneId,
      initialRows,
    );
    flushFrames();
    await Promise.resolve();

    // Settle at the bottom and send a new prompt to establish the 75% send floor.
    transcript.scrollToEnd({ source: "manual", behavior: "auto" });
    flushFrames();
    const sentKey = "msg-sent";
    const withSentRows = [...initialRows, makeRow(sentKey)];
    renderAnnounced(withSentRows);
    flushFrames();
    transcript.scrollToEnd({ source: "manual", behavior: "auto" });
    flushFrames();
    renderAnnounced(withSentRows);
    flushFrames();
    expect(host.virtualizer.options.paddingEnd ?? 0).toBeGreaterThan(0);
    expect(host.followsEnd).toBe(true);

    // Start an explicit message reveal targeting an older message (msg-0).
    expect(transcript.revealMessage("msg-0")).toBe(true);
    const targetOffset = 180;
    host.offsetState.scrollCommand =
      commandTarget === "message"
        ? { behavior: "auto", target: "message", message: "msg-0" }
        : { behavior: "smooth", target: "message-offset", offset: targetOffset };
    container.scrollTop = targetOffset;

    // Grow row 3 (between target msg-0 and floor start msg-sent) by +64 px and commit.
    const floorStartBefore = host.virtualizer.measurementsCache[8]?.start;
    expect(typeof floorStartBefore).toBe("number");
    host.virtualizer.resizeItem(3, 184);
    renderAnnounced(withSentRows);

    expect(host.virtualizer.measurementsCache[8]?.start).toBe(floorStartBefore! + 64);
    expect(container.scrollTop).toBe(targetOffset);
  },
);

it("reads newly mounted row heights synchronously from the row element registry without querySelector", async () => {
  const flushFrames = stubAnimationFrames();
  transcriptDomState.measuredRowHeight = 120;
  const rows = contentRows(8);
  const { container, host, renderAnnounced } = await mountAnnouncedTranscript(
    "send-floor-registry-read",
    rows,
    { canFollowEnd: () => true },
  );
  flushFrames();
  await Promise.resolve();
  scrollReader(container, transcriptSize(container) - 600);

  const querySelectorSpy = vi.spyOn(host.contentElement!, "querySelector");
  const measuredHeight = 160;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const height =
      this instanceof HTMLElement && this.dataset.virtualRowKey === "row:registry-sent"
        ? measuredHeight
        : 120;
    return new DOMRect(0, 0, 800, height);
  });

  const nextKey = "row:registry-sent";
  const nextRows: TestContentRow[] = [
    ...rows,
    { kind: "content", key: nextKey, content: <div>Tall newly sent prompt</div> },
  ];
  host.virtualizer.itemSizeCache.delete(nextKey);
  renderAnnounced(nextRows);

  expect(querySelectorSpy).not.toHaveBeenCalled();
  // 75% of 600px viewport = 450px; subtracting the synchronous 160px registry read leaves 290px
  // (rather than 450 - 56 = 394px from the unmeasured fallback).
  expect(host.virtualizer.options.paddingEnd).toBe(Math.round(600 * 0.75) - measuredHeight);
});
