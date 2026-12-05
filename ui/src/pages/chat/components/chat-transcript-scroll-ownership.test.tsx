/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeChatHost } from "../chat-host.test-support.ts";
import { stubAnimationFrames } from "../chat-view.test-helpers.ts";
import { handleChatScroll, handleChatScrollTakeover } from "../scroll.ts";
import {
  configureNativeKeyTarget,
  nativeControlNavigationCases,
} from "../test-helpers/chat-scroll-input.tsx";
import {
  contact,
  mountTestTranscript,
  numberedContentRows,
  render,
  renderReadyRows,
} from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript as createTranscript } from "./chat-transcript-controller.ts";
import {
  publishTranscriptScroll,
  subscribeTranscriptScroll,
} from "./chat-transcript-scroll-events.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  resizeObservers,
  transcriptDomState,
  transcriptSize,
  type TestContentRow,
} from "./chat-transcript.test-support.ts";

const cleanups: (() => void)[] = [];
function makeTranscript(...args: Parameters<typeof createTranscript>) {
  const transcript = createTranscript(...args);
  cleanups.push(transcript.dispose);
  return transcript;
}
function contentRow(key: string, label = key): TestContentRow {
  return { kind: "content", key, content: <div>{label}</div> };
}
function createPolicyTranscript(paneId: string) {
  const policy = makeChatHost({ chatHasAutoScrolled: true });
  const transcript = makeTranscript(() => paneId, {
    canFollowEnd: () => !policy.chatFollowLocked,
    onReaderScroll: (towardEnd) => handleChatScrollTakeover(policy, towardEnd),
  });
  return {
    policy,
    transcript,
    mount: (rows = numberedContentRows(12)) => mountTestTranscript(paneId, rows, transcript),
  };
}

function resize(element: Element, height: number) {
  for (const observer of resizeObservers) {
    observer.emitTarget(element, 800, height);
  }
}
function viewport(
  element: HTMLElement,
  height: number | (() => number),
  scrollHeight: number | (() => number),
) {
  const dimension = (value: number | (() => number)) => ({
    configurable: true,
    ...(typeof value === "number" ? { value } : { get: value }),
  });
  Object.defineProperties(element, {
    clientHeight: dimension(height),
    scrollHeight: dimension(scrollHeight),
  });
}
function expectReader(policy: ReturnType<typeof makeChatHost>, locked: boolean) {
  expect([policy.chatFollowLocked, policy.chatReadingHistory]).toEqual([locked, locked]);
}
function recordWrites(container: HTMLElement) {
  const writes: ScrollToOptions[] = [];
  container.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === "object") {
      writes.push(options);
      container.scrollTop = options.top ?? container.scrollTop;
    }
  };
  return writes;
}

function nativeScroll(container: HTMLElement, offset: number) {
  container.scrollTop = offset;
  container.dispatchEvent(new Event("scroll"));
}
function measuredRowBeforeReader(container: HTMLElement): HTMLElement {
  const row = expectDefined(
    [...container.querySelectorAll<HTMLElement>(".chat-virtual-row:not([data-prepared-row])")].find(
      (element) => Number(element.dataset.index) * 120 < container.scrollTop,
    ),
    "measured row beginning above the reader offset",
  );
  expect(row.offsetHeight).toBe(120);
  return row;
}
function connectPolicy(
  policy: ReturnType<typeof makeChatHost>,
  transcript: ReturnType<typeof createTranscript>,
  container: HTMLElement,
) {
  policy.chatScrollElement = () => container;
  policy.chatIsProgrammaticScroll = () => transcript.isProgrammaticScroll;
  policy.chatIsMaintenanceScroll = () => transcript.isMaintenanceScroll;
  const onScroll = (event: Event) => handleChatScroll(policy, event);
  container.addEventListener("scroll", onScroll);
  cleanups.push(() => container.removeEventListener("scroll", onScroll));
}
async function mountRestoration(paneId: string, height: number) {
  const flushFrames = stubAnimationFrames();
  const rows = numberedContentRows(40);
  const mounted = await mountTestTranscript(
    paneId,
    rows,
    makeTranscript(() => paneId),
  );
  const range = { height };
  viewport(mounted.container, 600, () => range.height);
  return {
    ...mounted,
    range,
    rows,
    writes: recordWrites(mounted.container),
    settled: vi.fn(),
    finishFrames: () => {
      for (let frame = 0; frame < 15; frame++) {
        flushFrames();
        mounted.renderRows(rows);
      }
    },
  };
}

beforeEach(installTranscriptDomMocks);

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
  vi.useRealTimers();
  resetTranscriptTestDom();
});

it("renders the first row delivered to an initially empty transcript", async () => {
  const { mount } = createPolicyTranscript("empty-first-row");
  const { container, renderRows } = await mount([]);
  renderRows([contentRow("first", "First reply")]);
  expect(container.querySelector(".chat-virtual-row")?.textContent).toBe("First reply");
});

it.each(["resize clamp", "native return"] as const)(
  "distinguishes a %s after same-range reader scrolling before composer layout",
  async (movement) => {
    // The frame fixture must restore native rAF after the fake clock is uninstalled.
    vi.useFakeTimers({ toNotFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const flushFrames = stubAnimationFrames();
    transcriptDomState.measuredRowHeight = 1000;
    const container = document.body.appendChild(document.createElement("div"));
    let viewportHeight = 400;
    viewport(container, () => viewportHeight, 1000);
    container.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      const offset = typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
      container.scrollTop = Math.min(offset, 1000 - viewportHeight);
    };
    let updateRequested = true;
    const onReaderScroll = vi.fn();
    const transcript = makeTranscript(() => `composer-reader-${movement}`, {
      canFollowEnd: () => false,
      onReaderScroll,
    });
    cleanups.push(
      transcript.subscribe(() => {
        updateRequested = true;
      }),
    );
    const rows = [contentRow("long-run", "Long transcript run")];
    const commitRequestedUpdate = async () => {
      // TanStack queues its host notification behind updateComplete.
      await Promise.resolve();
      if (updateRequested) {
        updateRequested = false;
        render(
          transcript.renderSession(`agent:main:composer-reader-${movement}`, (session) =>
            renderReadyRows(session, rows),
          ),
          container,
        );
        transcript.update();
      }
      // Connected row refs measure after their two owned microtask checkpoints.
      await Promise.resolve();
      await Promise.resolve();
      flushFrames();
    };
    transcript.start();
    await commitRequestedUpdate();
    await commitRequestedUpdate();
    transcript.scrollToOffset(100);
    await commitRequestedUpdate();
    await commitRequestedUpdate();

    nativeScroll(container, 200);
    await commitRequestedUpdate();
    // Both offsets stay in one long row and away from the physical end.
    nativeScroll(container, 550);
    await commitRequestedUpdate();
    onReaderScroll.mockClear();

    publishTranscriptScroll(container, { type: "composer-input" });
    if (movement === "resize clamp") {
      viewportHeight = 500;
      container.scrollTop = 500;
    } else {
      // Native movement can reach the old end before its scroll event.
      container.scrollTop = 600;
      viewportHeight = 300;
    }
    container.dispatchEvent(new Event("scroll"));

    expect(container.scrollTop).toBe(movement === "resize clamp" ? 500 : 700);
    if (movement === "resize clamp") {
      expect(onReaderScroll).not.toHaveBeenCalled();
    } else {
      expect(onReaderScroll).toHaveBeenCalledExactlyOnceWith(true);
    }
  },
);

it.each([
  ...(["following", "reading", "wheel", "key", "pointer", "touch"] as const).map((intent) => ({
    intent,
    nativeResize: "none" as const,
  })),
  ...(["following", "reading", "wheel"] as const).flatMap((intent) =>
    (["growth", "shrink"] as const).map((nativeResize) => ({ intent, nativeResize })),
  ),
])(
  "preserves $intent ownership through composer $nativeResize and row growth",
  async ({ intent, nativeResize }) => {
    const flushFrames = stubAnimationFrames();
    const { policy, transcript, mount } = createPolicyTranscript(`footer-${intent}`);
    const { container } = await mount();
    viewport(container, 400, 2000);
    container.scrollTop = 1600;
    policy.chatLastScrollTop = 1600;
    connectPolicy(policy, transcript, container);
    transcript.scrollToEnd({ behavior: "auto" });
    if (intent === "reading") {
      policy.chatFollowLocked = true;
      policy.chatReadingHistory = true;
    }
    const corrections: Array<{ before: number; after: number }> = [];
    const stopObserving = subscribeTranscriptScroll(container, (observation) => {
      if (observation.type === "resize" && observation.scrollCorrection) {
        corrections.push(observation.scrollCorrection);
      }
    });
    if (nativeResize !== "none") {
      // beforeinput records intent without measuring. The native edit then
      // changes the viewport before either the overflow or resize observer.
      publishTranscriptScroll(container, { type: "composer-input" });
      Object.defineProperty(container, "clientHeight", {
        configurable: true,
        value: nativeResize === "growth" ? 350 : 450,
      });
      container.scrollTop = nativeResize === "growth" ? 1572 : 1550;
    }
    publishTranscriptScroll(container, { type: "composer-layout", changed: true });
    stopObserving();
    if (nativeResize !== "none") {
      const follows = intent !== "reading";
      const nativeOffset = nativeResize === "growth" ? 1572 : 1550;
      const endOffset = nativeResize === "growth" ? 1650 : 1550;
      expect(container.scrollTop).toBe(follows ? endOffset : nativeOffset);
      expect(corrections).toEqual(
        follows ? [{ before: nativeResize === "growth" ? 1572 : 1600, after: endOffset }] : [],
      );
    }
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 2087 });
    transcript.update();
    if (intent === "wheel") {
      container.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    } else if (intent === "key") {
      container.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    } else if (intent === "pointer") {
      container.dispatchEvent(new PointerEvent("pointerdown"));
    } else if (intent === "touch") {
      const touches = [contact(1, container)];
      container.dispatchEvent(new TouchEvent("touchstart", { touches, changedTouches: touches }));
    }
    container.dispatchEvent(new Event("scroll"));
    expectReader(policy, intent !== "following");
    flushFrames();
    expectReader(policy, intent !== "following");
  },
);

it.each([
  ["pointer", {}, false, false],
  ["touch", {}, false, false],
  ["horizontal wheel", { deltaX: 120, deltaY: 0 }, false, false],
  ["horizontal up", { deltaX: 120, deltaY: -1 }, false, false],
  ["horizontal down", { deltaX: 120, deltaY: 1 }, true, true],
  ["vertical up", { deltaY: -120 }, false, true],
  ["vertical down", { deltaY: 120 }, true, false],
  ["ctrl wheel", { ctrlKey: true }, false, false],
  ["shift wheel", { shiftKey: true }, false, false],
  ["alt wheel", { altKey: true }, false, false],
  ["meta wheel", { metaKey: true }, false, false],
] as const)("preserves reader ownership for %s", async (input, wheel, reading, expectedReader) => {
  stubAnimationFrames();
  const { policy, transcript, mount } = createPolicyTranscript(`contact-${input}`);
  const { container } = await mount();
  viewport(container, 400, 2000);
  connectPolicy(policy, transcript, container);
  transcript.scrollToEnd({ behavior: "auto" });
  nativeScroll(container, 1600);
  if (reading) {
    handleChatScrollTakeover(policy, false);
  }

  if (input === "pointer") {
    container.dispatchEvent(new PointerEvent("pointerdown"));
  } else if (input === "touch") {
    const touches = [contact(1, container)];
    container.dispatchEvent(new TouchEvent("touchstart", { touches, changedTouches: touches }));
    container.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: touches }));
  } else {
    container.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, ...wheel }));
  }
  expectReader(policy, expectedReader);
  publishTranscriptScroll(container, { type: "composer-input" });
  nativeScroll(container, 1572);
  expect(container.scrollTop).toBe(expectedReader ? 1572 : 1600);
  expectReader(policy, expectedReader);
});

it.each([
  { top: 120, overscroll: "auto", follows: true, input: "wheel" },
  { top: 0, overscroll: "auto", follows: false, input: "wheel" },
  { top: 0, overscroll: "contain", follows: true, input: "wheel" },
  { top: 0, overscroll: "contain", follows: true, input: "PageUp" },
])(
  "respects nested $input ownership at $top with $overscroll chaining",
  async ({ top, overscroll, follows, input }) => {
    stubAnimationFrames();
    const { policy, transcript, mount } = createPolicyTranscript(`nested-${top}-${overscroll}`);
    const { container } = await mount();
    viewport(container, 400, 2000);
    connectPolicy(policy, transcript, container);
    transcript.scrollToEnd({ behavior: "auto" });
    nativeScroll(container, 1600);
    const nested = container.appendChild(document.createElement("div"));
    nested.style.overflowY = "auto";
    nested.style.overscrollBehaviorY = overscroll;
    viewport(nested, 100, 400);
    nested.scrollTop = top;
    nested.dispatchEvent(
      input === "wheel"
        ? new WheelEvent("wheel", { deltaY: -120, bubbles: true })
        : new KeyboardEvent("keydown", { key: input, bubbles: true }),
    );
    expectReader(policy, !follows);
  },
);

it("keeps a wheel departure when adjacent composer input precedes its native scroll event", async () => {
  stubAnimationFrames();
  const { policy, transcript, mount } = createPolicyTranscript("wheel-before-composer-input");
  const { container } = await mount();
  viewport(container, 400, 2000);
  connectPolicy(policy, transcript, container);
  transcript.scrollToEnd({ behavior: "auto" });
  nativeScroll(container, 1600);

  container.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
  publishTranscriptScroll(container, { type: "composer-input" });
  nativeScroll(container, 1480);

  expect(container.scrollTop).toBe(1480);
  expectReader(policy, true);
  publishTranscriptScroll(container, { type: "composer-layout", changed: true });
  expect(container.scrollTop).toBe(1480);
});

it.each([
  ["PageUp", () => new KeyboardEvent("keydown", { key: "PageUp" }), true],
  ["ArrowUp", () => new KeyboardEvent("keydown", { key: "ArrowUp" }), true],
  ["Home", () => new KeyboardEvent("keydown", { key: "Home" }), true],
  ["Shift-Space", () => new KeyboardEvent("keydown", { key: " ", shiftKey: true }), true],
  ["PageDown", () => new KeyboardEvent("keydown", { key: "PageDown" }), false],
  ["pointer contact", () => new PointerEvent("pointerdown"), false],
] as const)(
  "%s establishes reader policy before native movement at the end",
  async (name, input, away) => {
    const { policy, transcript, mount } = createPolicyTranscript(`end-input-${name}`);
    const { container } = await mount();
    viewport(container, 400, 2000);
    nativeScroll(container, 1600);
    connectPolicy(policy, transcript, container);
    policy.chatLastScrollTop = 1600;
    container.dispatchEvent(input());
    expectReader(policy, away);
    // The next content receipt may request follow before the key's native scroll arrives.
    expect(transcript.scrollToEnd({ source: "auto" })).toBe(!away);
    expect(container.scrollTop).toBe(1600);
  },
);

it("grows the native range before compensating fractional row growth above a reader", async () => {
  const flushFrames = stubAnimationFrames();
  transcriptDomState.measuredRowHeight = 120;
  const { policy, transcript, mount } = createPolicyTranscript("measurement-extent");
  const rows = numberedContentRows(12);
  const { container, renderRows } = await mount(rows);
  viewport(container, 600, () => transcriptSize(container) + 84);
  container.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === "object") {
      container.scrollTop = Math.min(
        options.top ?? container.scrollTop,
        container.scrollHeight - container.clientHeight,
      );
    }
  };
  connectPolicy(policy, transcript, container);
  resize(container, 600);
  flushFrames();
  nativeScroll(container, container.scrollHeight - container.clientHeight);
  container.dispatchEvent(new WheelEvent("wheel", { deltaY: -24 }));
  nativeScroll(container, container.scrollTop - 24);
  expectReader(policy, true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  container.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(150);
  renderRows(rows);
  await vi.advanceTimersByTimeAsync(0);
  const row = measuredRowBeforeReader(container);
  const before = container.scrollTop;
  Object.defineProperty(row, "offsetHeight", { configurable: true, value: 160.375 });
  resize(row, 160.375);
  // Row observer delivery defers its compensation to the next native frame.
  expect(container.scrollTop).toBe(before);
  flushFrames();
  // Observe the first compensation, before a render or retry can conceal native clamping.
  expect(container.scrollTop).toBe(before + 40.375);
  container.dispatchEvent(new Event("scroll"));
  expectReader(policy, true);
});

it("keeps native reader movement before a queued message-anchor restoration", async () => {
  const flushFrames = stubAnimationFrames();
  transcriptDomState.measuredRowHeight = 3000;
  const paneId = "reader-before-anchor-restoration";
  const transcript = makeTranscript(() => paneId, { canFollowEnd: () => false });
  const refs = transcript.renderSession(
    `agent:main:${paneId}`,
    (session) => session.messageElements,
  );
  const rows: TestContentRow[] = [
    {
      kind: "content",
      key: "long-row",
      content: (
        <div
          ref={refs.forKey("reader-message")}
          class="chat-bubble"
          data-message-id="reader-message"
        >
          Retained message
        </div>
      ),
    },
  ];
  const { container, session, renderRows } = await mountTestTranscript(paneId, rows, transcript);
  session.layout.ready = true;
  viewport(container, 600, 3000);
  const bubble = expectDefined(container.querySelector(".chat-bubble"), "retained message");
  Object.defineProperty(bubble, "getBoundingClientRect", {
    value: () => new DOMRect(0, 1000 - container.scrollTop, 800, 100),
  });
  const messageRows = new Map([["reader-message", "long-row"]]);
  session.syncMessageRows(messageRows, messageRows);
  transcript.scrollToOffset(824);
  renderRows(rows);
  flushFrames();
  await Promise.resolve();
  await Promise.resolve();
  container.dispatchEvent(new WheelEvent("wheel", { deltaY: -24 }));
  nativeScroll(container, 800);
  expect(transcript.isPositionSettled).toBe(true);
  expect(container.scrollTop).toBe(800);
  expect(bubble.getBoundingClientRect().top).toBe(200);
  session.preserveReaderPosition();
  renderRows(rows);

  // The browser moves first; its scroll event can follow the queued geometry commit.
  container.scrollTop = 776;
  expect(bubble.getBoundingClientRect().top).toBe(224);
  await Promise.resolve();
  await Promise.resolve();

  expect(container.scrollTop).toBe(776);
  expect(bubble.getBoundingClientRect().top).toBe(224);
  container.dispatchEvent(new Event("scroll"));
  await Promise.resolve();
  expect(container.scrollTop).toBe(776);
});

it("preserves reader policy when row measurement clamps a positive adjustment to the end", async () => {
  const flushFrames = stubAnimationFrames();
  transcriptDomState.measuredRowHeight = 120;
  const { policy, transcript, mount } = createPolicyTranscript("measurement-reader");
  const rows: TestContentRow[] = numberedContentRows(12);
  const { container, renderRows } = await mount(rows);
  const total = transcriptSize(container);
  let maxScrollTop = total + 84 - 600;
  viewport(container, 600, () => maxScrollTop + 600);
  container.scrollTo = (options?: ScrollToOptions | number) => {
    if (typeof options === "object") {
      container.scrollTop = Math.min(options.top ?? container.scrollTop, maxScrollTop);
    }
  };
  policy.chatScrollElement = () => container;
  policy.chatIsProgrammaticScroll = () => transcript.isProgrammaticScroll;
  container.addEventListener("scroll", (event) => handleChatScroll(policy, event));
  resize(container, 600);
  flushFrames();
  nativeScroll(container, total + 84 - 600);
  container.dispatchEvent(new WheelEvent("wheel", { deltaY: -24 }));
  container.scrollTop -= 24;
  container.dispatchEvent(new Event("scroll"));
  expect(policy.chatReadingHistory).toBe(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  container.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(150);
  renderRows(rows);
  await vi.advanceTimersByTimeAsync(0);
  const row = measuredRowBeforeReader(container);
  Object.defineProperty(row, "offsetHeight", { configurable: true, value: 160 });
  resize(row, 160);
  flushFrames();
  expect(container.scrollTop).toBe(total + 84 - 600);
  container.dispatchEvent(new Event("scroll"));
  expectReader(policy, true);
  // A partial sizer commit lets TanStack retry the clamped adjustment as an absolute write.
  maxScrollTop += 16;
  renderRows(rows);
  expect(container.scrollTop).toBe(maxScrollTop);
  // The dock can keep shrinking the scroll range before the native read-back arrives.
  maxScrollTop -= 8;
  nativeScroll(container, maxScrollTop);
  expectReader(policy, true);
  container.dispatchEvent(new WheelEvent("wheel", { deltaY: 1 }));
  expectReader(policy, false);
  expect(transcript.isProgrammaticScroll).toBe(false);
});

it.each(["native return", "resize clamp"] as const)(
  "preserves a pending %s before above-reader resize compensation",
  async (movement) => {
    const flushFrames = stubAnimationFrames();
    transcriptDomState.measuredRowHeight = 120;
    const { policy, transcript, mount } = createPolicyTranscript(`resize-arrival-${movement}`);
    const rows = numberedContentRows(12);
    const { container, renderRows } = await mount(rows);
    let nativeHeight = transcriptSize(container) + 84;
    viewport(container, 600, () => nativeHeight);
    container.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options === "object") {
        container.scrollTop = Math.min(options.top ?? container.scrollTop, nativeHeight - 600);
      }
    };
    connectPolicy(policy, transcript, container);
    resize(container, 600);
    flushFrames();
    const originalEnd = nativeHeight - 600;
    nativeScroll(container, originalEnd);
    container.dispatchEvent(new WheelEvent("wheel", { deltaY: -80 }));
    nativeScroll(container, originalEnd - 80);
    expectReader(policy, true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.advanceTimersByTime(150);
    renderRows(rows);
    await vi.advanceTimersByTimeAsync(0);
    const row = measuredRowBeforeReader(container);
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => new DOMRect(0, -200, 800, 120),
    });

    // Neither movement has delivered its native scroll event yet. A shrink
    // reaches the end from above; only the reader's positive return grants follow.
    if (movement === "native return") {
      container.scrollTop = originalEnd;
    } else {
      nativeHeight -= 120;
      container.scrollTop = nativeHeight - 600;
    }
    Object.defineProperty(row, "offsetHeight", { configurable: true, value: 100 });
    resize(row, 100);
    expectReader(policy, movement === "resize clamp");
    container.dispatchEvent(new Event("scroll"));
    flushFrames();
    expectReader(policy, movement === "resize clamp");
    expect(transcript.scrollToEnd({ source: "auto" })).toBe(movement === "native return");
  },
);

it.each([
  ["wheel", null, (): null => null, false],
  ["downward wheel", null, (): null => null, false],
  ["stationary wheel", null, (): null => null, false],
  ["pointer", null, (): null => null, false],
  ["latest", null, (): null => null, false],
  ["automatic follow", null, (): null => null, true],
  ["text input", "ArrowUp", () => <input />, true],
  ["range input", "Home", () => <input type="range" />, true],
  ["range Space", " ", () => <input type="range" />, false],
  ["select", "ArrowUp", () => <select />, true],
  [
    "editable child",
    "ArrowUp",
    () => (
      <div contenteditable="true">
        <span>Text</span>
      </div>
    ),
    true,
  ],
  ["shadow input", "ArrowUp", () => <input />, true],
  ["button", " ", () => <button>Play</button>, true],
  ["button PageUp", "PageUp", () => <button>Play</button>, false],
  ["link Space", " ", () => <a href="#">Details</a>, false],
  ["listbox", "PageUp", () => <select size={2} />, true],
  ["textarea", " ", () => <textarea>Text</textarea>, true],
  [
    "handled player",
    " ",
    () => <div onKeyDown={(event) => event.preventDefault()}>Player</div>,
    true,
  ],
  ["transcript text", "PageUp", () => <span>History</span>, false],
  ["readonly content", "End", () => <div contenteditable="false">History</div>, false],
  // The pane keyboard suite covers native-control/platform variants.
  // Retain downward nested scrolling and media boundaries in restoration.
  ["native video", "End", () => <video controls />, true],
  ["native audio paging", "PageDown", () => <audio controls />, false],
  ...nativeControlNavigationCases.filter(
    ([name, key]) => name.startsWith("Mac textarea ") && (key === "End" || key === "PageDown"),
  ),
] as const)(
  "resolves pending restoration ownership for %s",
  async (command, key, content, preservesRestore, fixture = {}) => {
    const view = await mountRestoration(`restore-${command}`, 800);
    const { container, transcript } = view;
    transcript.scrollToOffset(420, view.settled);
    view.renderRows(view.rows);
    expect(view.settled).not.toHaveBeenCalled();
    if (key) {
      const target = container.appendChild(document.createElement("div"));
      render(content(), target);
      const restorePlatform = configureNativeKeyTarget(
        expectDefined(target.firstElementChild, "native control"),
        fixture,
      );
      const keyboardTarget = expectDefined(
        target.querySelector("span") ?? target.firstElementChild,
        "keyboard target",
      );
      if (command === "shadow input") {
        target.attachShadow({ mode: "open" }).append(keyboardTarget);
      }
      keyboardTarget.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          shiftKey: fixture.shiftKey,
          ctrlKey: fixture.ctrlKey,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
      restorePlatform();
    } else if (["wheel", "downward wheel", "stationary wheel", "pointer"].includes(command)) {
      container.dispatchEvent(
        command === "pointer"
          ? new PointerEvent("pointerdown")
          : new WheelEvent("wheel", { deltaY: command === "wheel" ? -100 : 100 }),
      );
      if (command !== "stationary wheel") {
        nativeScroll(container, command === "downward wheel" ? 520 : 300);
      }
    } else if (command === "automatic follow") {
      expect(transcript.scrollToEnd({ source: "auto" })).toBe(false);
    } else {
      expect(transcript.scrollToEnd()).toBe(true);
    }
    const inputOffset = container.scrollTop;
    view.writes.length = 0;
    if (preservesRestore) {
      view.range.height = 4800;
    }
    view.finishFrames();
    if (preservesRestore) {
      expect(view.settled).toHaveBeenCalledWith({ scrollTop: 420, anchorToEnd: false });
      expect(container.scrollTop).toBe(420);
    } else {
      expect(view.settled).not.toHaveBeenCalled();
      expect(view.writes.some((write) => write.top === 420)).toBe(false);
      expect(container.scrollTop).toBe(inputOffset);
    }
  },
);

it("keeps reader input in control after a reachable restoration settles", async () => {
  const view = await mountRestoration("settled-restore-input", 4800);
  const { container, transcript } = view;
  transcript.scrollToOffset(420, view.settled);
  view.renderRows(view.rows);
  expect(view.settled).toHaveBeenCalledWith({ scrollTop: 420, anchorToEnd: false });

  view.writes.length = 0;
  container.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
  nativeScroll(container, 300);
  view.finishFrames();

  expect(container.scrollTop).toBe(300);
  expect(view.writes.some((write) => write.top === 420)).toBe(false);
});
