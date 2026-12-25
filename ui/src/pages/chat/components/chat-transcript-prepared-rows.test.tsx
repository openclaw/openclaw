/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerMcpAppUnmountTarget } from "../../../components/mcp-app-unmount.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { createFrameClock } from "../../../test-helpers/animation-frame-clock.ts";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { yieldChatTask } from "../yield-chat-task.ts";
import { prepareGroupedMessage } from "./chat-message-bubble-presentation.ts";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import { prepareMessageMarkdown } from "./chat-message-text-preparation.ts";
import { ChatTimestamp } from "./chat-message-timestamp-view.tsx";
import { createMessageGroup } from "./chat-message.test-support.ts";
import { emitTranscriptResize } from "./chat-transcript-fixture.test-support.tsx";
import { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { GuardedTranscriptItem } from "./chat-transcript-render-guard.ts";
import { prewarmGroupedMessage } from "./chat-transcript-row-prewarm.ts";
import { ChatSessionVirtualizerHost } from "./chat-transcript-virtualizer-host.ts";
import {
  installTranscriptDomMocks,
  mockScrolledRects,
  resetTranscriptTestDom,
  threadProps,
  transcriptRows,
} from "./chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }
  resetTranscriptTestDom();
  vi.useRealTimers();
});

async function settle() {
  for (let turn = 0; turn < 6; turn++) {
    await Promise.resolve();
    flush();
  }
}

function guardedRow(
  group: ReturnType<typeof createMessageGroup>,
  completedFrame: boolean,
  frameKey = group.key,
) {
  return new GuardedTranscriptItem(
    [group],
    completedFrame
      ? {
          kind: "frame",
          frame: {
            kind: "agent-run-frame",
            key: frameKey,
            runId: group.key,
            boundaryId: group.key,
            outcome: { kind: "completed", actionOwner: group.messages.at(-1)! },
            parts: [group],
          },
          options: {
            streamOptions: {},
            partDependencies: (part) => [part],
            renderGroupOptions: () => ({ showReasoning: false }),
            isWorkExpanded: () => false,
            onToggleWork: () => {},
          },
        }
      : {
          kind: "group",
          group,
          options: { showReasoning: false },
        },
  );
}

async function transcriptFixture(
  initialOffset: number | null = 0,
  idlePreparation = false,
  ordinary = false,
  viewportHeight = 600,
) {
  let now = 1;
  const { frames, request, cancel } = createFrameClock();
  let nextIdle = 0;
  const idleCallbacks = new Map<number, IdleRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  if (idlePreparation) {
    vi.stubGlobal(
      "requestIdleCallback",
      vi.fn((callback: IdleRequestCallback) => {
        idleCallbacks.set(++nextIdle, callback);
        return nextIdle;
      }),
    );
    vi.stubGlobal(
      "cancelIdleCallback",
      vi.fn((id: number) => idleCallbacks.delete(id)),
    );
  }
  mockScrolledRects(viewportHeight);
  const container = document.body.appendChild(document.createElement("div"));
  Object.defineProperties(container, {
    clientHeight: { configurable: true, value: viewportHeight },
    offsetWidth: { configurable: true, value: 800 },
    offsetHeight: { configurable: true, value: viewportHeight },
    scrollHeight: {
      configurable: true,
      get: () => Number.parseFloat(host.contentElement?.style.height ?? "0") || 0,
    },
  });
  container.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === "object") {
      container.scrollTop = Math.max(
        0,
        Math.min(options.top ?? container.scrollTop, container.scrollHeight - viewportHeight),
      );
    }
  };
  let rows: TranscriptRow<number>[] = Array.from({ length: 256 }, (_, index) => {
    return {
      kind: "item",
      key: `fragment:${index}`,
      item: index,
      estimatedSize: 100,
      prewarm: ordinary,
    };
  });
  const groups = ordinary
    ? rows.map((_, index) =>
        createMessageGroup(
          {
            role: "assistant",
            content: `Ordinary ${viewportHeight} message ${index}`,
            timestamp: index,
          },
          "assistant",
        ),
      )
    : [];
  let presented = true;
  let queued = false;
  let disposed = false;
  let preparationCost = 0;
  const rowHeights = new WeakMap<HTMLElement, number>();
  const resizeRow = (row: HTMLElement, height: number) => {
    rowHeights.set(row, height);
    emitTranscriptResize(row, 800, height);
  };
  const renderRow = vi.fn((row: TranscriptRow<number>) => {
    now += preparationCost;
    if (!ordinary) {
      return <span>Message {row.kind === "item" ? row.item : ""}</span>;
    }
    const group = groups[row.kind === "item" ? row.item : 0]!;
    return guardedRow(group, false);
  });
  let renderer = renderRow;
  const draw = vi.fn(() => {
    const root = host.render(rows, renderer, null, false, null, presented);
    if (root.parentElement !== container) {
      container.append(root);
    }
    host.update();
    flush();
  });
  const host = new ChatSessionVirtualizerHost(
    () => {
      if (!queued) {
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (!disposed) {
            draw();
          }
        });
      }
    },
    initialOffset,
    undefined,
  );
  disposers.push(() => {
    disposed = true;
    host.dispose();
  });
  host.layout.configureRows(
    threadProps("prepared-rows", "agent:main:prepared-rows", []),
    "gutter",
    false,
  );
  host.connect();
  draw();
  await settle();
  emitTranscriptResize(container, 800, viewportHeight);
  await settle();
  return {
    container,
    host,
    draw,
    renderRow,
    groups,
    resizeRow,
    elapse(milliseconds: number) {
      now += milliseconds;
    },
    async appendRow() {
      const item = rows.length;
      rows = [...rows, { kind: "item", key: `fragment:${item}`, item, estimatedSize: 100 }];
      draw();
      await settle();
    },
    async updateRow(index: number, item: number) {
      rows[index] = {
        kind: "item",
        key: `fragment:${index}`,
        item,
        estimatedSize: 100,
      };
      draw();
      await settle();
    },
    async replaceRenderer() {
      renderer = vi.fn((row: TranscriptRow<number>) => (
        <span>Updated {row.kind === "item" ? row.item : ""}</span>
      ));
      draw();
      await settle();
    },
    async frame(count = 1, measure = true, timestampLag = 0) {
      for (let index = 0; index < count; index++) {
        if (initialOffset === null && host.initialRange.pending) {
          await yieldChatTask();
        }
        now += 16;
        const pending = [...frames.values()];
        frames.clear();
        for (const callback of pending) {
          callback(now - timestampLag);
        }
        await settle();
        if (measure) {
          for (const row of container.querySelectorAll<HTMLElement>(".chat-virtual-row")) {
            emitTranscriptResize(row, 800, rowHeights.get(row) ?? 100);
          }
        }
        await settle();
      }
    },
    async idle(available = 10, costPerRow = 0) {
      preparationCost = costPerRow;
      const pending = [...idleCallbacks.values()];
      idleCallbacks.clear();
      for (const callback of pending) {
        callback({ didTimeout: false, timeRemaining: () => available });
      }
      preparationCost = 0;
      await settle();
      for (const row of container.querySelectorAll<HTMLElement>(".chat-virtual-row")) {
        emitTranscriptResize(row, 800, rowHeights.get(row) ?? 100);
      }
      await settle();
    },
    async task(elapsed = 0) {
      now += elapsed;
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      }
      await settle();
    },
    async scrollTo(index: number) {
      container.scrollTop = index * 100;
      container.dispatchEvent(new Event("scroll"));
      await settle();
    },
    async present(value: boolean) {
      presented = value;
      draw();
      await settle();
    },
  };
}

it("bounds initial HTML warming and keeps distant rows out of the DOM", async () => {
  const view = await transcriptFixture(0, true, true);
  const count = () => view.container.querySelectorAll(".chat-virtual-row").length;
  const elements = count();
  await view.idle(0);
  for (let turn = 0; turn < 160; turn++) {
    await view.idle(10, 1);
    await view.frame(2, false);
  }
  await view.frame(1, false);
  expect(prewarmGroupedMessage(view.groups[96]!.messages[0]!.message, {})).toBe(false);
  expect(prewarmGroupedMessage(view.groups[200]!.messages[0]!.message, {})).toBe(true);
  expect(view.container.querySelector('[data-virtual-row-key="fragment:9"]')).not.toBeNull();
  expect(view.container.querySelector('[data-virtual-row-key="fragment:200"]')).toBeNull();
  expect(count()).toBeLessThanOrEqual(elements + 12);

  view.elapse(150);
  const idleRequests = vi.mocked(requestIdleCallback).mock.calls.length;
  for (let update = 0; update < 5; update++) {
    view.draw();
    await settle();
    await view.idle();
  }
  expect(requestIdleCallback).toHaveBeenCalledTimes(idleRequests);
});

it.each(["group", "frame"] as const)(
  "finishes fragment warming for an oversized completed %s",
  async (kind) => {
    const group = createMessageGroup({}, "assistant", {
      messages: Array.from({ length: 40 }, (_, index) => ({
        key: `${kind}-oversized-${index}`,
        message: { role: "assistant", content: `**${kind}-oversized-${index}**` },
      })),
    });
    for (const { message } of group.messages) {
      expect(prewarmGroupedMessage(message, {}, "html")).toBe(true);
    }
    const renderer = new ChatTranscriptRenderer();
    renderer.contentFor([{ kind: "item", key: group.key, item: group }], () =>
      guardedRow(group, kind === "frame"),
    );
    await waitForSolid(() => expect(renderer.prewarmRow(0, "fragment")).toBe(true));
    for (let source = 1; source < 8; source++) {
      expect(renderer.prewarmRow(0, "fragment")).toBe(true);
    }
    expect(renderer.prewarmRow(0, "fragment")).toBe(false);
  },
);

it("mounts prewarmed assistant text around an image without parsing it again", async () => {
  const message = {
    role: "assistant",
    content: [
      { type: "text", text: "**Prepared image caption**" },
      {
        type: "image",
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a34sAAAAASUVORK5CYII=",
        alt: "Synthetic prepared image",
      },
      { type: "text", text: "Text after the image." },
    ],
  };
  expect(prewarmGroupedMessage(message, {}, "fragment")).toBe(true);
  const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
  const view = mountSolid(GroupedMessage, {
    preparation: prepareChatMessageRender(message),
    messageKey: "prepared-image",
    options: { isStreaming: false, showReasoning: false },
  });
  disposers.push(view.dispose);
  await settle();
  expect(view.container.textContent).toContain("Prepared image caption");
  expect(view.container.textContent).toContain("Text after the image.");
  await waitForSolid(() =>
    expect(view.container.querySelector('img[alt="Synthetic prepared image"]')).not.toBeNull(),
  );
  expect(view.container.textContent).not.toContain("OPENCLAWMEDIASLOT");
  expect(parse).not.toHaveBeenCalled();
});

it("warms an embedded widget's caption without mounting the widget", () => {
  const message = {
    role: "assistant",
    content:
      '**Prepared widget caption**\n\n[embed ref="prepared-caption-chart" title="Synthetic chart" height="220" /]',
  };
  const state = prepareGroupedMessage(prepareChatMessageRender(message), "prepared-widget", {
    isStreaming: false,
    showReasoning: false,
  });
  expect(state.assistantViewBlocks).toHaveLength(1);
  expect(state.bodyMarkdown).not.toContain("[embed");
  expect(prewarmGroupedMessage(message, {}, "fragment")).toBe(true);
  const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
  const prepared = prepareMessageMarkdown(
    state.bodyMarkdown!,
    "prepared-widget",
    { role: "assistant", isStreaming: false },
    state.markdownRenderOptions,
  );
  expect(prepared.parts()[0]).toEqual(
    expect.objectContaining({
      html: expect.stringContaining("<strong>Prepared widget caption</strong>"),
    }),
  );
  expect(parse).not.toHaveBeenCalled();
});

it.each([600, 1400])("warms HTML beyond a bounded run of mounted rows (%i px)", async (height) => {
  const view = await transcriptFixture(0, true, true, height);
  for (let turn = 0; turn < 160; turn++) {
    await view.idle(10, 1);
    await view.frame(2, false);
  }
  const mounted = () => transcriptRows(view.container).length;
  expect(prewarmGroupedMessage(view.groups[96]!.messages[0]!.message, {}, "html")).toBe(false);
  expect(mounted()).toBeLessThanOrEqual((2 * height) / 100 + 2);

  await view.scrollTo(96);
  await view.frame(8);
  expect(view.container.textContent).toContain(`Ordinary ${height} message 96`);
  expect(mounted()).toBeLessThanOrEqual((3 * height) / 100 + 2);
});

it("keeps a nearby row mounted while scrolling away and back, within a bounded run", async () => {
  const view = await transcriptFixture();
  await view.frame(8);
  const first = view.container.querySelector('[data-virtual-row-key="fragment:5"]');
  expect(first).not.toBeNull();
  const preparations = () =>
    view.renderRow.mock.calls.filter(([row]) => row.key === "fragment:5").length;
  const initialPreparations = preparations();
  await view.scrollTo(8);
  await view.frame(3);
  expect(view.container.querySelector('[data-virtual-row-key="fragment:5"]')).toBe(first);
  await view.scrollTo(0);
  expect(view.container.querySelector('[data-virtual-row-key="fragment:5"]')).toBe(first);
  expect(preparations()).toBe(initialPreparations);
  await view.updateRow(5, 2005);
  expect(preparations()).toBe(initialPreparations + 1);
  expect(first?.textContent).toBe("Message 2005");
  await view.replaceRenderer();
  expect(first?.textContent).toBe("Updated 2005");

  for (let index = 16; index < 240; index += 8) {
    await view.scrollTo(index);
    await view.frame(2);
    expect(transcriptRows(view.container).length).toBeLessThan(24);
    expect(
      view.container.querySelector(`[data-virtual-row-key="fragment:${index}"]`),
    ).not.toBeNull();
  }
  expect(first?.isConnected).toBe(false);
});

it("keeps an app beyond the viewport running when a reply appends a row", async () => {
  const view = await transcriptFixture();
  await view.scrollTo(100);
  await view.frame(8);
  const row = view.container.querySelector<HTMLElement>('[data-virtual-row-key="fragment:110"]')!;
  expect(view.host["virtualizer"].range!.endIndex).toBeLessThan(109);
  const teardown = vi.fn(async () => {});
  const app = Object.assign(row.appendChild(document.createElement("div")), {
    teardown,
    restartAfterTeardown: vi.fn(),
  });
  disposers.push(registerMcpAppUnmountTarget(app));

  await view.appendRow();
  await view.frame(2);
  expect(teardown).not.toHaveBeenCalled();
  expect(app.isConnected).toBe(true);
  expect(view.host.layout.rows).toHaveLength(257);

  await view.scrollTo(10);
  await view.frame(8);
  expect(teardown).toHaveBeenCalledOnce();
});

it("pauses queued preparation while hidden and retires it on disconnect", async () => {
  const view = await transcriptFixture();
  await view.frame(8);
  await view.scrollTo(80);
  await view.present(false);
  const hiddenRows = transcriptRows(view.container);
  await view.frame(8);
  expect(transcriptRows(view.container)).toEqual(hiddenRows);

  await view.present(true);
  await view.frame(3);
  expect(transcriptRows(view.container).some((row) => !hiddenRows.includes(row))).toBe(true);
  await view.scrollTo(160);
  view.host.disconnect();
  await settle();
  expect(transcriptRows(view.container)).toHaveLength(0);
  await view.frame(8);
  expect(transcriptRows(view.container)).toHaveLength(0);
});

it("releases initial viewport rows when the tail grows before reader navigation", async () => {
  const view = await transcriptFixture(null);
  await view.frame(32);
  const tail = view.container.querySelector<HTMLElement>('[data-virtual-row-key="fragment:255"]');
  expect(tail).not.toBeNull();
  expect(transcriptRows(view.container).length).toBeGreaterThan(1);

  view.resizeRow(tail!, 900);
  await settle();
  await view.frame(32);

  expect(transcriptRows(view.container).length).toBeLessThanOrEqual(10);
  expect(transcriptRows(view.container)).toContain(tail);
});

it("advances a relative timestamp without refreshing its message", async () => {
  const now = Date.UTC(2026, 9, 26, 12);
  vi.useFakeTimers({ now });
  try {
    const view = mountSolid<Parameters<typeof ChatTimestamp>[0]>(ChatTimestamp, {
      timestamp: now - 60_000,
    });
    disposers.push(view.dispose);
    const time = view.container.querySelector("time");
    expect(time?.textContent).toBe("1m ago");

    await vi.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(view.container.querySelector("time")).toBe(time);
    expect(time?.textContent).toBe("2m ago");
  } finally {
    vi.useRealTimers();
  }
});

it("updates the settled scroll window without re-entering the caller renderer", async () => {
  const view = await transcriptFixture(0, true);
  await view.frame(8);
  const draws = view.draw.mock.calls.length;
  await view.scrollTo(120);
  expect(view.draw.mock.calls).toHaveLength(draws);
  expect(view.container.querySelector('[data-virtual-row-key="fragment:120"]')).not.toBeNull();
  expect(view.container.scrollTop).toBe(12_000);
});

it.each(["group", "frame"] as const)(
  "finishes active warming when one completed %s exceeds the character budget",
  (kind) => {
    const group = createMessageGroup({}, "assistant", {
      messages: Array.from({ length: 120 }, (_, index) => ({
        key: `${kind}-large-idle-${index}`,
        message: {
          role: "assistant",
          content: `**${kind}-large-idle-${index}** ${"row text ".repeat(4300)}`,
        },
      })),
    });
    const renderer = new ChatTranscriptRenderer();
    renderer.contentFor(
      [
        { kind: "item", key: group.key, item: group },
        { kind: "item", key: `${group.key}-neighbor`, item: group },
      ],
      () => guardedRow(group, kind === "frame"),
    );
    let work = 0;
    while (work < 125 && renderer.prewarmRow(0, "fragment")) {
      renderer.prewarmRow(1, "fragment");
      work++;
    }
    expect(work).toBeLessThan(125);
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    for (let step = 0; step < 125; step++) {
      const before = parse.mock.calls.length;
      const worked = renderer.prewarmRow(0, "idle-html");
      expect(parse.mock.calls.length - before).toBeLessThanOrEqual(1);
      if (!worked) {
        break;
      }
    }
  },
);
