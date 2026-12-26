/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { stubAnimationFrames } from "../chat-view.test-helpers.ts";
import { mountTestTranscript } from "../test-helpers/chat-transcript-native.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import {
  emitTranscriptResize,
  setTranscriptViewport,
} from "./chat-transcript-fixture.test-support.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  type TestContentRow,
} from "./chat-transcript.test-support.ts";

let flushFrames: () => void;
beforeEach(() => {
  installTranscriptDomMocks();
  flushFrames = stubAnimationFrames();
});
afterEach(resetTranscriptTestDom);

async function commitLayout() {
  flush();
  await Promise.resolve();
  flushFrames();
  flush();
}

const rowMap = (...keys: string[]) => new Map(keys.map((key) => [key, key]));

it.each([
  "projection",
  "none",
  "idle at end",
  "wheel",
  "touch",
  "disconnect",
  "new reveal",
] as const)("retains only the current deferred reply target after %s", async (interruption) => {
  const projected = interruption === "projection";
  const paneId = projected ? "projected-reply" : `reveal-${interruption}`;
  const transcript = createChatTranscript(() => paneId);
  const refs = transcript.renderSession(
    `agent:main:${paneId}`,
    (session) => session.messageElements,
  );
  const row = (key: string, ref = key): TestContentRow => ({
    kind: "content",
    key,
    content: <div ref={refs.forKey(ref)} class="chat-bubble" data-entry-id={key} />,
  });
  const rows = [row("first", projected ? "optimistic-first" : "first"), row("second")];
  const { container, session, renderRows } = await mountTestTranscript(
    paneId,
    projected ? [rows[1]!] : rows,
    transcript,
  );
  try {
    if (!projected) {
      setTranscriptViewport(container, interruption === "idle at end" ? 600 : 2000);
    }
    session.syncMessageRows(
      rowMap("first", "second"),
      projected ? new Map() : rowMap("first", "second"),
    );
    if (!projected) {
      renderRows(rows);
    }
    const scrollTo = vi.spyOn(container, "scrollTo");
    let bubbles = [...container.querySelectorAll(".chat-bubble")];
    if (interruption === "idle at end") {
      vi.useFakeTimers({ toNotFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    }
    if (projected) {
      expect(transcript.revealMessage("unknown")).toBe(false);
    }
    expect(transcript.revealMessage("first")).toBe(true);
    if (projected) {
      expect(transcript.scrollToEnd({ source: "auto" })).toBe(false);
      await Promise.resolve();
      await commitLayout();
      expect(container.querySelector('[data-entry-id="first"]')).toBeNull();
      renderRows(rows);
      await commitLayout();
      bubbles = [...container.querySelectorAll(".chat-bubble")];
      expect(bubbles[0]!.classList.contains("chat-bubble--reply-target")).toBe(false);
      emitTranscriptResize(bubbles[0]!.closest(".chat-virtual-row")!, 800, 100);
      await commitLayout();
    } else if (interruption === "wheel") {
      scrollTo.mockClear();
      container.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      expect(scrollTo).toHaveBeenCalledExactlyOnceWith({
        top: container.scrollTop,
        behavior: "instant",
      });
    } else if (interruption === "idle at end") {
      container.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(150);
    } else if (interruption === "new reveal") {
      expect(transcript.revealMessage("second")).toBe(true);
    } else if (interruption === "touch") {
      container.dispatchEvent(new TouchEvent("touchstart"));
    } else if (interruption === "disconnect") {
      transcript.dispose();
    }
    await Promise.resolve();
    await commitLayout();
    expect(bubbles.map((bubble) => bubble.classList.contains("chat-bubble--reply-target"))).toEqual(
      [["projection", "none", "idle at end"].includes(interruption), interruption === "new reveal"],
    );
  } finally {
    transcript.dispose();
    vi.useRealTimers();
  }
});

it("waits for a parked reply row to enter the active range before reading its geometry", async () => {
  const transcript = createChatTranscript(() => "parked-reply");
  const refs = transcript.renderSession(
    "agent:main:parked-reply",
    (session) => session.messageElements,
  );
  const row = (key: string): TestContentRow => ({
    kind: "content",
    key,
    content: <div ref={refs.forKey(key)} class="chat-bubble" data-entry-id={key} />,
  });
  const rows = [row("first"), row("second")];
  const { container, session, renderRows } = await mountTestTranscript(
    "parked-reply",
    rows,
    transcript,
  );
  try {
    setTranscriptViewport(container, 2000);
    session.syncMessageRows(rowMap("first", "second"), rowMap("first", "second"));
    const target = container.querySelector<HTMLElement>('[data-entry-id="first"]')!;
    const virtualRow = target.closest<HTMLElement>(".chat-virtual-row")!;
    const measure = vi.fn(() => new DOMRect(0, 0, 800, 600));
    target.getBoundingClientRect = measure;
    virtualRow.dataset.preparedRow = "true";
    virtualRow.style.opacity = "0";
    expect(transcript.revealMessage("first")).toBe(true);
    await commitLayout();
    expect(measure).not.toHaveBeenCalled();
    expect(target.classList.contains("chat-bubble--reply-target")).toBe(false);

    delete virtualRow.dataset.preparedRow;
    virtualRow.style.opacity = "";
    renderRows(rows);
    await commitLayout();
    expect(measure).toHaveBeenCalled();
    expect(target.classList.contains("chat-bubble--reply-target")).toBe(true);
  } finally {
    transcript.dispose();
  }
});

it("cancels an active live-follow glide before measuring a quoted-message reveal target", async () => {
  const transcript = createChatTranscript(() => "reveal-cancels-glide");
  const refs = transcript.renderSession(
    "agent:main:reveal-cancels-glide",
    (session) => session.messageElements,
  );
  const rows: TestContentRow[] = [
    {
      kind: "content",
      key: "first",
      content: <div ref={refs.forKey("first")} class="chat-bubble" data-entry-id="first" />,
    },
    {
      kind: "content",
      key: "second",
      content: <div ref={refs.forKey("second")} class="chat-bubble" data-entry-id="second" />,
    },
  ];
  const { container, session } = await mountTestTranscript(
    "reveal-cancels-glide",
    rows,
    transcript,
  );
  try {
    setTranscriptViewport(container, 2000);
    session.syncMessageRows(rowMap("first", "second"), rowMap("first", "second"));
    let glideActive = true;
    const cancelGlide = vi.fn(() => {
      glideActive = false;
    });
    session.offsetState.cancelFollowGrowth = cancelGlide;

    // Automatic end settling preserves the active glide.
    session.cancelScroll(true);
    expect(cancelGlide).not.toHaveBeenCalled();
    expect(glideActive).toBe(true);

    const target = container.querySelector<HTMLElement>('[data-entry-id="first"]')!;
    let glideActiveDuringMeasure: boolean | undefined;
    target.getBoundingClientRect = () => {
      glideActiveDuringMeasure = glideActive;
      return new DOMRect(0, 120, 800, 60);
    };

    expect(transcript.revealMessage("first")).toBe(true);
    expect(cancelGlide).toHaveBeenCalledTimes(1);
    await commitLayout();
    expect(glideActiveDuringMeasure).toBe(false);
    expect(target.classList.contains("chat-bubble--reply-target")).toBe(true);
  } finally {
    transcript.dispose();
  }
});
