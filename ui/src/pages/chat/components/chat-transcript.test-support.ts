import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, vi } from "vitest";
import { resetChatThreadState } from "../chat-thread.ts";
import { resetThreadPresentation, type ChatThreadProps } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";

export const observedElements = new Set<Element>();
export const resizeObservers = new Set<RecordingResizeObserver>();
export const transcriptDomState = { measuredRowHeight: 100, detachedRowHeight: 100 };

class RecordingResizeObserver implements ResizeObserver {
  private readonly targets = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObservers.add(this);
  }

  observe(target: Element): void {
    this.targets.add(target);
    observedElements.add(target);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
    observedElements.delete(target);
  }

  disconnect(): void {
    for (const target of this.targets) {
      this.unobserve(target);
    }
    resizeObservers.delete(this);
  }

  emit(width: number, height: number): void {
    const entries = [...this.targets].map((target) => this.entry(target, width, height));
    if (entries.length > 0) {
      this.callback(entries, this);
    }
  }

  emitTarget(target: Element, width: number, height: number): void {
    if (this.targets.has(target)) {
      this.callback([this.entry(target, width, height)], this);
    }
  }

  observes(target: Element): boolean {
    return this.targets.has(target);
  }

  private entry(target: Element, width: number, height: number): ResizeObserverEntry {
    return {
      target,
      borderBoxSize: [{ inlineSize: width, blockSize: height }],
    } as unknown as ResizeObserverEntry;
  }
}

const defaultMessages = [
  { role: "user", content: "message one", timestamp: 1_000 },
  { role: "assistant", content: "reply one", timestamp: 2_000 },
  { role: "user", content: "message two", timestamp: 3_000 },
  { role: "assistant", content: "reply two", timestamp: 4_000 },
];

export function threadProps(
  paneId: string,
  sessionKey = "agent:main:main",
  messages: unknown[] = defaultMessages,
  overrides: Partial<ChatThreadProps> = {},
): ChatThreadProps {
  return {
    paneId,
    sessionKey,
    selectedSession: undefined,
    loading: false,
    messages,
    toolMessages: [],
    streamSegments: [],
    stream: null,
    streamStartedAt: null,
    queue: [],
    showThinking: false,
    showToolCalls: false,
    sessions: null,
    assistantName: "Molty",
    assistantAvatar: null,
    ...overrides,
  };
}

export const transcriptMessage = <Content>(
  role: string,
  content: Content,
  timestamp = 1_000,
  extra = {},
) => ({ role, content, timestamp, ...extra });

export function requireElement(container: ParentNode, selector: string): HTMLElement {
  return expectDefined(container.querySelector<HTMLElement>(selector), selector);
}

export function transcriptRows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(".chat-virtual-row")];
}

export function transcriptSize(container: ParentNode): number {
  const extent = requireElement(container, ".chat-thread-inner--virtual");
  return Number.parseFloat(extent.style.height);
}

export async function flushDeferredRowPrune(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  if (!vi.isFakeTimers() && !vi.isMockFunction(requestAnimationFrame)) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }
}

export function mockScrolledRects(height: number): void {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    let top = 0;
    for (let parent = this.parentElement; parent; parent = parent.parentElement) {
      top -= parent.scrollTop;
    }
    return new DOMRect(0, top, 800, height);
  });
}

export function useTranscriptDom(resetView?: () => void): void {
  beforeEach(installTranscriptDomMocks);
  if (!resetView) {
    afterEach(resetTranscriptTestDom);
    return;
  }
  afterEach(() => {
    resetView();
    resetTranscriptTestDom();
  });
}

export function installTranscriptDomMocks(): void {
  observedElements.clear();
  resizeObservers.clear();
  transcriptDomState.measuredRowHeight = 100;
  transcriptDomState.detachedRowHeight = 100;
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  vi.spyOn(Element.prototype, "scrollTo").mockImplementation(() => {});
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("chat-thread") ? 600 : clientHeight.get!.call(this);
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.isConnected
      ? transcriptDomState.measuredRowHeight
      : transcriptDomState.detachedRowHeight;
  });
  mockScrolledRects(600);
}

export function resetTranscriptTestDom(): void {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetThreadPresentation();
  resetChatThreadState();
  document.body.replaceChildren();
}

export type TestContentRow = Extract<TranscriptRow, { kind: "content" }>;
