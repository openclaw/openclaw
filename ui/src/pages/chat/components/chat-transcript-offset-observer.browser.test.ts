import { Virtualizer } from "@tanstack/virtual-core";
import { createEffect, createRoot, createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { flush } from "../../../test-helpers/solid-settle.ts";
import "../../../styles.css";
import "../../../styles/chat.ts";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import {
  observeTranscriptOffset,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
import { TranscriptPrependAnchor } from "./chat-transcript-prepend-anchor.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it("publishes native scroll policy and row position in one Solid update", async () => {
  const viewport = document.body.appendChild(document.createElement("div"));
  viewport.style.cssText = "height: 100px; overflow: auto; scroll-behavior: auto";
  viewport.appendChild(document.createElement("div")).style.height = "1000px";
  onTestFinished(() => viewport.remove());
  const updates: Array<readonly [number, number]> = [];
  createRoot((dispose) => {
    onTestFinished(dispose);
    const [policy, setPolicy] = createSignal(0);
    const [position, setPosition] = createSignal(0);
    createEffect(
      () => [policy(), position()],
      (value) => {
        updates.push(value);
      },
    );
    const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
      count: 0,
      getScrollElement: () => viewport,
      estimateSize: () => 40,
      scrollToFn: vi.fn(),
      observeElementRect: vi.fn(),
      observeElementOffset: vi.fn(),
    });
    virtualizer.scrollElement = viewport;
    virtualizer.targetWindow = window;
    onTestFinished(
      observeTranscriptOffset(
        {
          state: new TranscriptOffsetState(),
          getScrollElement: () => viewport,
          endAnchor: new TranscriptEndAnchor(() => {}),
          prependAnchor: new TranscriptPrependAnchor(new Map(), vi.fn(), () => false),
          canFollowEnd: () => false,
          isProgrammaticScroll: () => false,
          isMaintenanceScroll: () => false,
          cancelScroll: vi.fn(),
          onLayoutCorrection: vi.fn(),
          invalidate: vi.fn(),
          onOffset: vi.fn(),
          onReaderScroll: vi.fn(),
          onComposerLayout: vi.fn(),
          onNativeScroll: () => setPolicy(1),
        },
        virtualizer,
        () => setPosition(1),
      ),
    );
  });
  flush();
  viewport.scrollTop = 20;
  await vi.waitFor(() => expect(updates.at(-1)).toEqual([1, 1]));
  expect(updates).toEqual([
    [0, 0],
    [1, 1],
  ]);
});
