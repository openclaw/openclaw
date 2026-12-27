import { createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { createFrameClock } from "../../../test-helpers/animation-frame-clock.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { resetChatThreadState } from "../chat-thread.ts";
import { ChatConversationMobile } from "./chat-conversation-presentation.ts";
import { ChatThread } from "./chat-thread-view.tsx";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import { requireElement, threadProps } from "./chat-transcript.test-support.ts";
import "../../../styles.css";
import "../../../styles/chat.ts";
import "../../../styles/chat/composer-surface.css";

afterEach(() => {
  vi.unstubAllGlobals();
  resetChatThreadState("loading-width");
});

it.each([
  { width: 1280, details: 0, mobile: false, savedWidth: "", cached: true },
  { width: 1280, details: 0, mobile: false, savedWidth: "" },
  { width: 1280, details: 320, mobile: false, savedWidth: "" },
  { width: 1280, details: 0, mobile: false, savedWidth: "600px" },
  { width: 1280, details: 320, mobile: false, savedWidth: "none" },
  { width: 1280, details: 320, mobile: false, savedWidth: "50%" },
  { width: 1280, details: 320, mobile: false, savedWidth: "calc(50% + 10px)" },
  { width: 820, details: 0, mobile: false, savedWidth: "" },
  { width: 820, details: 320, mobile: false, savedWidth: "" },
  { width: 400, details: 0, mobile: true, savedWidth: "" },
])(
  "keeps loading and loaded columns aligned at $width px with $details px details and $savedWidth saved width (cached $cached)",
  async ({ width, details, mobile, savedWidth, cached = false }) => {
    await page.viewport(width, 800);
    const clock = createFrameClock();
    vi.stubGlobal("requestAnimationFrame", clock.request);
    vi.stubGlobal("cancelAnimationFrame", clock.cancel);
    const transcript = createChatTranscript(() => "loading-width");
    onTestFinished(() => transcript.dispose());
    const selectedSession = { key: "agent:main:main", kind: "direct", hasMessages: true } as const;
    const [props, setProps] = createSignal(
      threadProps("loading-width", undefined, [], {
        selectedSession,
        loading: true,
        routeLoadingSkeleton: true,
      }),
    );
    const view = mountSolid(() => (
      <div class="sidebar-region sidebar-region--desktop" style={{ height: "800px" }}>
        <section
          class="chat"
          style={{ "grid-area": "main", "--chat-thread-max-width": savedWidth || "48rem" }}
        >
          <div
            class="chat-main__conversation-frame"
            style={{ "--chat-details-space": details + "px" }}
          >
            <div class="chat-main__conversation">
              <ChatConversationMobile value={() => mobile}>
                <ChatThread props={props()} transcript={transcript} />
              </ChatConversationMobile>
            </div>
          </div>
        </section>
      </div>
    ));
    view.container.style.cssText = "position: fixed; inset: 0";
    flush();
    transcript.start();
    transcript.update();
    const bounds = () =>
      requireElement(view.container, ".chat-conversation-loading > div").getBoundingClientRect();
    const cold = bounds();
    clock.flush(performance.now());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    flush();
    clock.flush(performance.now());
    flush();
    const expectVisibleSkeleton = () => {
      expect(
        view.container.querySelectorAll(
          ".chat-conversation-loading, .lazy-view-state--loading, openclaw-panel-loading-skeleton",
        ),
      ).toHaveLength(1);
      expect(
        requireElement(view.container, ".skeleton").checkVisibility({
          visibilityProperty: true,
          opacityProperty: true,
        }),
      ).toBe(true);
    };
    expectVisibleSkeleton();
    const loading = bounds();
    setProps(threadProps("loading-width", undefined, [], { selectedSession, loading: true }));
    flush();
    expectVisibleSkeleton();
    const refreshLoading = bounds();
    view.container.dataset.cachedSession = String(cached);
    setProps(
      threadProps(
        "loading-width",
        undefined,
        [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hello" },
        ],
        { selectedSession },
      ),
    );
    flush();
    transcript.update();
    const column = requireElement(view.container, ".chat-thread-inner--virtual");
    expect(getComputedStyle(column).visibility).toBe("hidden");
    const skeleton = requireElement(view.container, ".chat-thread-inner--virtual .skeleton");
    expect(skeleton.checkVisibility({ visibilityProperty: true, opacityProperty: true })).toBe(
      true,
    );
    const thread = requireElement(view.container, ".chat-thread");
    const viewport = thread.getBoundingClientRect();
    const lastLine = Array.from(column.querySelectorAll(".skeleton")).at(-1)!;
    const clip = requireElement(column, ".chat-transcript-positioning").getBoundingClientRect();
    expect(clip.bottom).toBeGreaterThanOrEqual(lastLine.getBoundingClientRect().bottom);
    expect(thread.scrollHeight).toBe(thread.clientHeight);
    const rect = skeleton.getBoundingClientRect();
    expect(rect.bottom).toBeGreaterThan(viewport.top);
    expect(rect.top).toBeLessThan(viewport.bottom);
    expect(rect.right).toBeGreaterThan(viewport.left);
    expect(rect.left).toBeLessThan(viewport.right);
    await waitForSolid(() =>
      expect(view.container.querySelector(".chat-virtual-row")).not.toBeNull(),
    );
    await waitForSolid(() => {
      clock.flush(performance.now());
      expect(getComputedStyle(column).visibility).toBe("visible");
    });
    expect(
      view.container.querySelector(".chat-conversation-loading, openclaw-panel-loading-skeleton"),
    ).toBeNull();
    const loaded = requireElement(view.container, ".chat-thread-inner").getBoundingClientRect();
    expect(loaded.width).toBeGreaterThan(0);
    for (const pending of [cold, loading, refreshLoading]) {
      expect(pending.left).toBeCloseTo(loaded.left, 0);
      expect(pending.width).toBeCloseTo(loaded.width, 0);
    }
    setProps(threadProps("loading-width", undefined, []));
    flush();
    expect(view.container.querySelector(".agent-chat__empty")).not.toBeNull();
    expect(
      view.container.querySelector(".chat-conversation-loading, openclaw-panel-loading-skeleton"),
    ).toBeNull();
  },
);

it.each([
  { restoring: true, routeLoadingSkeleton: true },
  { restoring: true, routeLoadingSkeleton: false },
  { restoring: false, routeLoadingSkeleton: true },
  { restoring: false, routeLoadingSkeleton: false },
  { restoring: false, routeLoadingSkeleton: false, mobile: true },
  { restoring: false, routeLoadingSkeleton: true, mobile: true },
  { restoring: false, routeLoadingSkeleton: true, initialMobile: true, mobile: false },
  { restoring: false, routeLoadingSkeleton: false, initialMobile: true, mobile: false },
  { restoring: false, routeLoadingSkeleton: true, initialMobile: false, mobile: true },
  { restoring: false, routeLoadingSkeleton: false, initialMobile: false, mobile: true },
])(
  "preserves reveal timing without a cold placeholder (restoring $restoring, route $routeLoadingSkeleton, mobile $initialMobile to $mobile)",
  async ({ restoring, routeLoadingSkeleton, mobile = false, initialMobile = mobile }) => {
    const [isMobile, setMobile] = createSignal(initialMobile);
    const transcript = createChatTranscript(() => "loading-width");
    onTestFinished(() => transcript.dispose());
    const [populated, setPopulated] = createSignal(restoring);
    const props = () =>
      threadProps("loading-width", undefined, [], {
        restoring,
        loading: true,
        routeLoadingSkeleton,
        selectedSession: populated()
          ? { key: "agent:main:main", kind: "direct", hasMessages: true }
          : undefined,
      });
    const view = mountSolid(() => (
      <ChatConversationMobile value={isMobile}>
        <ChatThread props={props()} transcript={transcript} />
      </ChatConversationMobile>
    ));
    flush();
    transcript.start();
    transcript.update();
    if (!restoring) {
      await waitForSolid(() => expect(view.container.querySelector('[role="log"]')).not.toBeNull());
      expect(view.container.querySelector(".skeleton")).toBeNull();
      const thread = requireElement(view.container, '[role="log"]');
      setMobile(mobile);
      flush();
      expect(view.container.querySelector('[role="log"]')).toBe(thread);
      setPopulated(true);
      flush();
    }
    if (mobile) {
      const expectVisible = () =>
        expect(
          requireElement(view.container, ".chat-conversation-loading .skeleton").checkVisibility({
            visibilityProperty: true,
            opacityProperty: true,
          }),
        ).toBe(true);
      expectVisible();
      setMobile(false);
      flush();
      expectVisible();
      return;
    }
    const loader = requireElement(
      view.container,
      routeLoadingSkeleton ? ".lazy-view-state--loading" : "openclaw-panel-loading-skeleton",
    );
    const reveal = loader
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSAnimation && animation.animationName === "chat-skeleton-reveal",
      );
    if (!reveal) {
      throw new Error("Missing delayed skeleton reveal");
    }
    reveal.pause();
    reveal.currentTime = 499;
    expect(getComputedStyle(loader).visibility).toBe("hidden");
    reveal.currentTime = 575;
    expect(Number(getComputedStyle(loader).opacity)).toBeGreaterThan(0);
    expect(Number(getComputedStyle(loader).opacity)).toBeLessThan(1);
    reveal.currentTime = 650;
    expect(getComputedStyle(loader).opacity).toBe("1");
  },
);
