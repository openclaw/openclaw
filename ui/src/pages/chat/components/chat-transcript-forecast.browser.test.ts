import { Virtualizer } from "@tanstack/virtual-core";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import "../../../styles/chat/layout.css";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import type { TranscriptLayoutProps } from "./chat-transcript-layout.ts";
import { createTranscriptMessageElements } from "./chat-transcript-message-elements.ts";

it("keeps a painted forecast at the same position when it joins the transcript flow", () => {
  const viewport = document.body.appendChild(document.createElement("div"));
  const renderer = new ChatTranscriptRenderer();
  onTestFinished(() => {
    renderer.dispose();
    viewport.remove();
  });

  const rows = [40, 80, 80].map((height, index) => {
    const content = document.createElement("div");
    content.style.height = `${height}px`;
    return { kind: "content" as const, key: String(index), content };
  });
  const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: rows.length,
    getItemKey: String,
    getScrollElement: () => viewport,
    estimateSize: () => 80,
    initialRect: { height: 240, width: 400 },
    scrollToFn: vi.fn(),
    observeElementRect: vi.fn(),
    observeElementOffset: vi.fn(),
  });
  const props: TranscriptLayoutProps = {
    rows,
    getContent: (index) => rows[index]!.content,
    messageElements: createTranscriptMessageElements(() => undefined),
    activeRowKeys: new Set(["0"]),
    forecastRowKeys: new Set(["2"]),
    virtualizer,
    header: null,
    headerHeight: 0,
    scrollElementRef: vi.fn(),
    captureInteractionResize: vi.fn(),
    measureRowRefFor: () => vi.fn(),
    initialPositionPending: () => false,
    layout: new TranscriptLayoutOwner(() => undefined),
    presented: true,
    onCommit: vi.fn(),
  };
  const transcript = viewport.appendChild(renderer.render(props));
  renderer.connect();
  flush();

  const first = transcript.querySelector<HTMLElement>('[data-index="0"]')!;
  const forecast = transcript.querySelector<HTMLElement>('[data-index="2"]')!;
  const gap = () => forecast.getBoundingClientRect().top - first.getBoundingClientRect().bottom;
  expect(forecast.dataset.preparedRow).toBe("true");
  const before = gap();

  renderer.render({ ...props, activeRowKeys: new Set(["0", "2"]), forecastRowKeys: new Set() });
  flush();

  expect(forecast.dataset.preparedRow).toBeUndefined();
  expect(gap()).toBe(80);
  expect(before).toBe(gap());
});
