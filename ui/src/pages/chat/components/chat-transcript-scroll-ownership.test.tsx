/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { makeChatHost } from "../chat-host.test-support.ts";
import { createTestChatPane, getPaneTestRuntime } from "../chat-pane.test-support.ts";
import { stubAnimationFrames } from "../chat-view.test-helpers.ts";
import {
  handleChatScroll,
  handleChatScrollTakeover,
  scheduleCommittedChatScroll,
} from "../scroll.ts";
import { updateRealtimeTalkConversation } from "../talk/conversation.ts";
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
import { emitTranscriptResize } from "./chat-transcript-fixture.test-support.tsx";
import {
  publishTranscriptScroll,
  subscribeTranscriptScroll,
} from "./chat-transcript-scroll-events.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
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
    followEnd: (container: HTMLElement) => {
      viewport(container, 400, 2000);
      connectPolicy(policy, transcript, container);
      transcript.scrollToEnd({ behavior: "auto" });
      nativeScroll(container, 1600);
    },
  };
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
    [...container.querySelectorAll<HTMLElement>(".chat-virtual-row")].find(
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
    nativeScroll(container, 550);
    await commitRequestedUpdate();
    onReaderScroll.mockClear();

    publishTranscriptScroll(container, { type: "composer-input" });
    if (movement === "resize clamp") {
      viewportHeight = 500;
      container.scrollTop = 500;
    } else {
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
  const { policy, mount, followEnd } = createPolicyTranscript(`contact-${input}`);
  const { container } = await mount();
  followEnd(container);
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
    const { policy, mount, followEnd } = createPolicyTranscript(`nested-${top}-${overscroll}`);
    const { container } = await mount();
    followEnd(container);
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
  const { policy, mount, followEnd } = createPolicyTranscript("wheel-before-composer-input");
  const { container } = await mount();
  followEnd(container);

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
    expect(transcript.scrollToEnd({ source: "auto" })).toBe(!away);
    expect(container.scrollTop).toBe(1600);
  },
);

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
  renderRows(rows);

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
    emitTranscriptResize(container, 800, 600);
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

    if (movement === "native return") {
      container.scrollTop = originalEnd;
    } else {
      nativeHeight -= 120;
      container.scrollTop = nativeHeight - 600;
    }
    Object.defineProperty(row, "offsetHeight", { configurable: true, value: 100 });
    emitTranscriptResize(row, 800, 100);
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

it("keeps pane follow lock and Scroll to latest in sync when opening a disclosure before overflow", async () => {
  const flushFrames = stubAnimationFrames();
  const { policy, transcript, mount } = createPolicyTranscript("disclosure-before-overflow");
  const detailsRow: TestContentRow = {
    kind: "content",
    key: "short-run",
    content: (
      <details>
        <summary>Reasoning</summary>
        <div>Details</div>
      </details>
    ),
  };
  const { container } = await mount([detailsRow]);
  let scrollHeight = 320;
  viewport(container, 400, () => scrollHeight);
  container.scrollTop = 0;
  policy.chatLastScrollTop = 0;
  connectPolicy(policy, transcript, container);
  policy.chatScrollToEnd = (options) => transcript.scrollToEnd(options);

  expect(policy.chatFollowLocked).toBe(false);
  expect(transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(true);

  const summary = expectDefined(container.querySelector("summary"), "disclosure summary");
  summary.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  expect(policy.chatFollowLocked).toBe(true);
  expect(transcript.scrollToEnd({ source: "auto", behavior: "auto" })).toBe(false);

  // While the reply still fits inside the viewport, Scroll to latest stays hidden.
  scheduleCommittedChatScroll(policy, false, false, { source: "auto", contentChanged: true });
  flushFrames();
  expect(container.scrollTop).toBe(0);
  expect(policy.chatNewMessagesBelow).toBe(false);

  // Once the reply grows past the viewport and completes, Scroll to latest appears.
  scrollHeight = 960;
  scheduleCommittedChatScroll(policy, false, false, { source: "auto", contentChanged: true });
  flushFrames();
  expect(container.scrollTop).toBe(0);
  expect(policy.chatNewMessagesBelow).toBe(true);

  // If finalization collapses activity back within the 8 px end threshold, Scroll to latest hides while staying locked.
  scrollHeight = 406;
  scheduleCommittedChatScroll(policy, false, false, { source: "auto", contentChanged: true });
  flushFrames();
  expect(container.scrollTop).toBe(0);
  expect(policy.chatFollowLocked).toBe(true);
  expect(policy.chatNewMessagesBelow).toBe(false);
});

it("keeps Scroll to latest hidden at a positive offset while within the 8 px end threshold", async () => {
  const flushFrames = stubAnimationFrames();
  const { pane, state } = createTestChatPane({ client: createTestGatewayClient(async () => ({})) });
  const controller = getPaneTestRuntime(pane).chatState;
  cleanups.push(controller.dispose);
  const transcript = makeTranscript(() => "positive-offset-threshold", {
    canFollowEnd: () => !state.chatFollowLocked,
    onReaderScroll: (towardEnd) => handleChatScrollTakeover(state, towardEnd),
  });
  const { container } = await mountTestTranscript(
    "positive-offset-threshold",
    numberedContentRows(12),
    transcript,
  );
  let scrollHeight = 2000;
  viewport(container, 400, () => scrollHeight);
  container.scrollTop = 1600;
  state.chatHasAutoScrolled = true;
  state.chatLastScrollTop = 1600;
  state.chatLastScrollHeight = 2000;
  connectPolicy(state, transcript, container);
  state.chatScrollToEnd = (options) => transcript.scrollToEnd(options);
  transcript.scrollToEnd({ behavior: "auto" });

  // Start streaming via the real chat state controller.
  state.chatStream = "Short line:";
  controller.captureRenderChanges();
  controller.commitRender();
  flushFrames();

  // Scroll up 6 px (within 8 px threshold): locks follow, keeps Scroll to latest hidden.
  nativeScroll(container, 1594);
  expect(state.chatFollowLocked).toBe(true);
  expect(state.chatNewMessagesBelow).toBe(false);

  // Deliver a same-line token-only update through chat-state-controller (distance still 6 px <= 8 px).
  const readHeight = vi.spyOn(container, "scrollHeight", "get");
  state.chatStream = "Short line: token.";
  controller.captureRenderChanges();
  controller.commitRender();
  flushFrames();
  expect(readHeight).not.toHaveBeenCalled();
  expect(state.chatNewMessagesBelow).toBe(false);
  readHeight.mockRestore();

  // Once a token grows content past the 8 px threshold (distance = 26 px), measured resize reveals Scroll to latest.
  scrollHeight = 2020;
  state.chatStream = "Short line: token.\nNext line.";
  controller.captureRenderChanges();
  controller.commitRender();
  scheduleCommittedChatScroll(state, false, false, { source: "resize" });
  flushFrames();
  expect(state.chatNewMessagesBelow).toBe(true);
});

it("refreshes Scroll to latest when a disclosure or wrap toggle shrinks overflow without a new token", async () => {
  const flushFrames = stubAnimationFrames();
  const policy = makeChatHost({ chatHasAutoScrolled: true });
  const transcript = makeTranscript(() => "disclosure-shrink-latest", {
    canFollowEnd: () => !policy.chatFollowLocked,
    onReaderScroll: (towardEnd) => handleChatScrollTakeover(policy, towardEnd),
    onViewportResize: () => scheduleCommittedChatScroll(policy, false, false, { source: "resize" }),
  });
  const wrapRow: TestContentRow = {
    kind: "content",
    key: "code-wrap-row",
    content: (
      <button type="button" class="code-block-wrap" aria-pressed="true">
        Wrap
      </button>
    ),
  };
  const { container } = await mountTestTranscript(
    "disclosure-shrink-latest",
    [wrapRow],
    transcript,
  );
  let scrollHeight = 620;
  viewport(container, 400, () => scrollHeight);
  container.scrollTop = 0;
  policy.chatLastScrollTop = 0;
  policy.chatLastScrollHeight = 620;
  policy.chatFollowLocked = true;
  policy.chatNewMessagesBelow = true;
  connectPolicy(policy, transcript, container);
  policy.chatScrollToEnd = (options) => transcript.scrollToEnd(options);

  const wrapBtn = expectDefined(container.querySelector(".code-block-wrap"), "code wrap button");
  const row = expectDefined(container.querySelector<HTMLElement>(".chat-virtual-row"), "wrap row");
  wrapBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  // Unwrapping the code block shrinks the row height and commits back to 6 px overflow with no new token or scroll event.
  transcriptDomState.measuredRowHeight = 406;
  scrollHeight = 406;
  emitTranscriptResize(row, 800, 406);
  flushFrames();
  flushFrames();
  expect(policy.chatFollowLocked).toBe(true);
  expect(policy.chatNewMessagesBelow).toBe(false);

  // A subsequent delayed resize of the same row (e.g. rendered Mermaid diagram) crossing > 8 px reveals Scroll to latest again.
  transcriptDomState.measuredRowHeight = 680;
  scrollHeight = 680;
  emitTranscriptResize(row, 800, 680);
  flushFrames();
  flushFrames();
  expect(policy.chatFollowLocked).toBe(true);
  expect(policy.chatNewMessagesBelow).toBe(true);
});

it("reveals Scroll to latest on the first delayed row growth after upward wheel takeover at scrollTop 0", async () => {
  const flushFrames = stubAnimationFrames();
  const policy = makeChatHost({ chatHasAutoScrolled: true });
  const transcript = makeTranscript(() => "wheel-first-growth-latest", {
    canFollowEnd: () => !policy.chatFollowLocked,
    onReaderScroll: (towardEnd) => handleChatScrollTakeover(policy, towardEnd),
    onViewportResize: () => scheduleCommittedChatScroll(policy, false, false, { source: "resize" }),
  });
  const replyRow: TestContentRow = {
    kind: "content",
    key: "wheel-reply-row",
    content: <div class="chat-text">Initial reply that fits in viewport</div>,
  };
  transcriptDomState.measuredRowHeight = 240;
  const { container } = await mountTestTranscript(
    "wheel-first-growth-latest",
    [replyRow],
    transcript,
  );
  let scrollHeight = 240;
  viewport(container, 400, () => scrollHeight);
  container.scrollTop = 0;
  policy.chatLastScrollTop = 0;
  policy.chatLastScrollHeight = 240;
  connectPolicy(policy, transcript, container);
  policy.chatScrollToEnd = (options) => transcript.scrollToEnd(options);

  // Upward wheel at scrollTop === 0 while the transcript fits locks following without a disclosure click.
  container.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -40 }));
  expect(policy.chatFollowLocked).toBe(true);
  expect(policy.chatNewMessagesBelow).toBe(false);

  // The very first delayed row growth (e.g. diagram finishes rendering) pushes overflow > 8 px with no new token or scroll.
  const row = expectDefined(container.querySelector<HTMLElement>(".chat-virtual-row"), "wheel row");
  transcriptDomState.measuredRowHeight = 520;
  scrollHeight = 520;
  emitTranscriptResize(row, 800, 520);
  flushFrames();
  flushFrames();
  expect(policy.chatFollowLocked).toBe(true);
  expect(policy.chatNewMessagesBelow).toBe(true);
});

it("keeps Scroll to latest hidden on realtime Talk caption updates when paused at top of a fitting transcript", async () => {
  const flushFrames = stubAnimationFrames();
  const { pane, state } = createTestChatPane({ client: createTestGatewayClient(async () => ({})) });
  const controller = getPaneTestRuntime(pane).chatState;
  cleanups.push(controller.dispose);
  const transcript = makeTranscript(() => "talk-caption-fitting", {
    canFollowEnd: () => !state.chatFollowLocked,
    onReaderScroll: (towardEnd) => handleChatScrollTakeover(state, towardEnd),
  });
  const { container } = await mountTestTranscript(
    "talk-caption-fitting",
    numberedContentRows(1),
    transcript,
  );
  viewport(container, 400, () => 240);
  container.scrollTop = 0;
  state.chatHasAutoScrolled = true;
  state.chatLastScrollTop = 0;
  state.chatLastScrollHeight = 240;
  connectPolicy(state, transcript, container);
  controller.captureRenderChanges();
  controller.commitRender();
  flushFrames();

  // Pause via upward wheel at top while transcript still fits (distanceFromBottom <= 0).
  container.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -40 }));
  expect(state.chatFollowLocked).toBe(true);
  expect(state.chatNewMessagesBelow).toBe(false);

  // Realtime Talk caption updates within the fitting viewport must NOT show Scroll to latest.
  state.realtimeTalk.update({
    realtimeTalkConversationState: updateRealtimeTalkConversation(
      state.realtimeTalk.snapshot.realtimeTalkConversationState,
      { role: "assistant", itemId: "c1", text: "Hello live caption", final: false },
    ),
  });
  expect(state.chatFollowLocked).toBe(true);
  expect(state.chatNewMessagesBelow).toBe(false);
});
