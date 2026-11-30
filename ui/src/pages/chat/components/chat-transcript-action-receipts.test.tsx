/* @vitest-environment jsdom */
import { action, createMemo, createSignal, Loading, merge } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { updateLinkReaderDisplay } from "../../../components/markdown-link-display.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  cacheChatSessionSnapshot,
  createChatDisplayFacts,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "../session-message-cache.ts";
import { render } from "../test-helpers/chat-transcript-native.tsx";
import { getTranscriptState } from "./chat-thread-interactions.ts";
import { createTranscriptActions } from "./chat-transcript-actions.ts";
import { threadFixture } from "./chat-transcript-fixture.test-support.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  requireElement,
  threadProps,
  transcriptMessage,
} from "./chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);

it.each(["same", "different"] as const)(
  "delivers retained display receipts during a pending %s-scope frame",
  async (scope) => {
    const url = "https://github.com/example/project/pull/42";
    const id = "linked-answer";
    const linkKey = `pr:${url}`;
    const target = { sessionKey: "agent:main:direct:pending-display" };
    const host = {
      assistantAgentId: "main",
      settings: { gatewayUrl: "wss://display.example" },
    };
    const nextHost =
      scope === "same"
        ? host
        : { ...host, settings: { gatewayUrl: "wss://other-display.example" } };
    const message = transcriptMessage("assistant", url, 1_000, { __openclaw: { id } });
    const seed = (owner: typeof host): ChatMessageCache => {
      const cache: ChatMessageCache = new Map();
      cacheChatSessionSnapshot(cache, owner, target, {
        messages: [message],
        pagination: { hasMore: false },
        sessionId: "display-incarnation",
        rowDisplay: {
          [id]: {
            links: {
              [linkKey]: {
                title: "Synthetic change",
                badge: { label: "Open", tone: "positive" },
              },
            },
          },
        },
      });
      return cache;
    };
    const originalCache = seed(host);
    const nextCache = seed(nextHost);
    const props = threadProps(`pending-display-${scope}`, target.sessionKey, [message], {
      displayFacts: createChatDisplayFacts(originalCache, host, target),
    });
    const { container, transcript, rerender } = threadFixture(props);
    onTestFinished(() => {
      render(null, container);
      transcript.dispose();
    });
    rerender();
    const link = await waitForSolid(() => requireElement(container, "a.markdown-github-item"));
    expect(link.getAttribute("aria-description")).toBe("Open");

    const context = getTranscriptState(props.paneId).transcriptRenderContext;
    const held = Promise.withResolvers<null>();
    let publications = 0;
    let replaceFrame: (() => Promise<void>) | undefined;
    let pending: Promise<void> | undefined;
    const staging = mountSolid(() => {
      const [frame, setFrame] = createSignal({ props, ready: null as Promise<null> | null });
      const readiness = createMemo(() => frame().ready);
      replaceFrame = action(function* () {
        setFrame({
          props: { ...props, displayFacts: createChatDisplayFacts(nextCache, nextHost, target) },
          ready: held.promise,
        });
        yield held.promise;
      });
      const publication = createMemo(() => {
        // A new view frame creates function-backed props before its render settles.
        createTranscriptActions(
          context,
          merge(() => frame().props),
        );
        publications++;
        return readiness();
      });
      return <Loading>{publication()}</Loading>;
    });
    onTestFinished(async () => {
      held.resolve(null);
      await pending;
      await Promise.resolve();
      flush();
      staging.unmount();
    });
    pending = replaceFrame!();
    flush();
    expect(publications).toBe(2);
    expect(requireElement(container, "a.markdown-github-item")).toBe(link);
    expect(() =>
      updateLinkReaderDisplay(link, {
        url,
        title: "Synthetic change",
        badge: { label: "Merged", tone: "accent" },
      }),
    ).not.toThrow();
    const badge = (cache: ChatMessageCache, owner: typeof host) =>
      readChatSessionSnapshot(cache, owner, target)?.rowDisplay?.[id]?.links?.[linkKey]?.badge
        ?.label;
    expect(badge(originalCache, host)).toBe("Open");
    expect(badge(nextCache, nextHost)).toBe(scope === "same" ? "Merged" : "Open");
    held.resolve(null);
    await pending;
    await Promise.resolve();
    flush();
    expect(requireElement(container, "a.markdown-github-item")).toBe(link);
  },
);
