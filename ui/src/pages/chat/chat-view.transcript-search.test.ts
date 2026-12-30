// @vitest-environment jsdom

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import { registerModalSurface } from "../../components/overlay-registry.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { createTestChatPane, type TestChatPane } from "./chat-pane.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { getComposerTextarea, renderChatInto } from "./chat-view.test-helpers.ts";
import {
  getTranscriptState,
  resetTranscriptSession,
  toggleTranscriptSearch,
} from "./components/chat-thread-interactions.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

const searchChunk = vi.hoisted(() => {
  let release = () => {};
  return {
    gate: Promise.resolve(),
    hold() {
      this.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release() {
      release();
      this.gate = Promise.resolve();
    },
  };
});

vi.mock("./components/chat-transcript-search-content.tsx", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./components/chat-transcript-search-content.tsx")>();
  const { createSignal, Show } = await import("solid-js");
  return {
    ...actual,
    TranscriptSearchContent: (props: Parameters<typeof actual.TranscriptSearchContent>[0]) => {
      const [ready, setReady] = createSignal(false);
      void searchChunk.gate.then(() => setReady(true));
      return Show({
        get when() {
          return ready();
        },
        get children() {
          return actual.TranscriptSearchContent(props);
        },
      });
    },
  };
});

beforeEach(() => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  installTranscriptDomMocks();
});

afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
});

function waitForSearchFocus(container: HTMLElement) {
  const selector = '.agent-chat__search-bar input[type="text"]';
  return waitForSolid(() => expect(document.activeElement).toBe(container.querySelector(selector)));
}

function createPane() {
  const container = document.body.appendChild(createComposerContainer());
  const onClearReply = vi.fn();
  const onAbort = vi.fn();
  renderChatInto(container, {
    paneId: "primary",
    sessionKey: "agent:main:primary",
    replyTarget: { messageId: "quoted-message", text: "Keep this reply", senderLabel: "User" },
    canAbort: true,
    runActive: true,
    onClearReply,
    onAbort,
  });
  const composer = getComposerTextarea(container);
  const search = () =>
    expectDefined(
      container.querySelector<HTMLInputElement>(".agent-chat__search-bar input"),
      "search",
    );
  async function openSearch(query?: string, origin: HTMLElement = composer) {
    origin.focus();
    origin.dispatchEvent(key("f", { ctrlKey: true }));
    flush();
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(document.activeElement).toBe(search()));
    if (query !== undefined) {
      search().value = query;
      search().dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  return { container, composer, search, openSearch, onClearReply, onAbort };
}

const key = (value: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key: value, ...init, bubbles: true, cancelable: true });
const escape = () => key("Escape");

describe("Mac app search shortcut with the Home dock and lazy search", () => {
  const setMacApp = () => {
    Object.assign(window, { __OPENCLAW_NATIVE_WEB_CHROME__: true });
    document.documentElement.classList.add("openclaw-native-macos");
  };
  const searchInput = (pane: HTMLElement) =>
    pane.querySelector('.agent-chat__search-bar input[type="text"]');
  const searchBar = (pane: HTMLElement) => pane.querySelector(".agent-chat__search-bar");
  const press = (target: EventTarget, value: string, init: KeyboardEventInit = {}) => {
    const event = key(value, { bubbles: true, ...init });
    target.dispatchEvent(event);
    flush();
    return event;
  };
  const settleSearch = async () => {
    flush();
    await vi.dynamicImportSettled();
    flush();
  };
  const mountPagePane = async () => {
    const { pane } = createTestChatPane();
    pane.active = true;
    document.body.append(pane.element);
    await pane.updateComplete;
    return pane;
  };

  beforeEach(() => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    setMacApp();
  });

  afterEach(() => {
    searchChunk.release();
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
    document.documentElement.classList.remove("openclaw-native-macos");
  });

  const typeInSearch = (pane: HTMLElement, value: string) => {
    const input = expectDefined(
      pane.querySelector<HTMLInputElement>('.agent-chat__search-bar input[type="text"]'),
      "search input",
    );
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };

  it.each(["the sidebar", "the composer"])(
    "gives the search field focus from %s before search has loaded",
    async (origin) => {
      const pane = await mountPagePane();
      const composer = getComposerTextarea(pane);
      composer.value = "draft";
      if (origin === "the composer") {
        composer.focus();
      }

      searchChunk.hold();
      press(document.activeElement!, "f", { code: "KeyF", metaKey: true });
      await Promise.resolve();
      expect(document.activeElement).toBe(searchInput(pane));

      for (const typed of ["v", "Backspace", "Enter"]) {
        expect(press(document.activeElement!, typed).defaultPrevented).toBe(false);
      }
      expect(press(document.activeElement!, "v", { metaKey: true }).defaultPrevented).toBe(false);
      typeInSearch(pane, "vi");
      expect(document.activeElement).toBe(searchInput(pane));
      expect(composer.value).toBe("draft");
      expect(getTranscriptState(pane.presentationId).search.snapshot.query).toBe("");

      searchChunk.release();
      await settleSearch();
      await waitForSolid(() => {
        const { query, matches } = getTranscriptState(pane.presentationId).search.snapshot;
        expect(query).toBe("vi");
        expect(matches?.({ role: "user", content: "a video" })).toBe(true);
      });
      expect(document.activeElement).toBe(searchInput(pane));
      expect(composer.value).toBe("draft");
    },
  );

  it("keeps focus where the user moves it while search loads", async () => {
    const pane = await mountPagePane();
    const composer = getComposerTextarea(pane);

    searchChunk.hold();
    press(document.body, "f", { code: "KeyF", metaKey: true });
    await Promise.resolve();
    composer.focus();
    searchChunk.release();
    await settleSearch();
    await settleSearch();

    expect(searchInput(pane)).not.toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("turns off text correction, whose macOS bubble takes the first Escape", async () => {
    const pane = await mountPagePane();
    press(document.body, "f", { code: "KeyF", metaKey: true });
    await settleSearch();

    const input = expectDefined(searchInput(pane), "search input");
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.getAttribute("autocapitalize")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
  });

  it("closes with Escape before search has loaded", async () => {
    const pane = await mountPagePane();
    const composer = getComposerTextarea(pane);
    composer.focus();

    searchChunk.hold();
    press(composer, "f", { code: "KeyF", metaKey: true });
    await Promise.resolve();
    const closing = press(document.activeElement!, "Escape");
    await Promise.resolve();

    expect(closing.defaultPrevented).toBe(true);
    expect(searchBar(pane)).toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("leaves Cmd+F alone when the conversation is hidden", async () => {
    const pane = await mountPagePane();
    vi.spyOn(pane, "conversationPresented", "get").mockReturnValue(false);

    const event = press(document.body, "f", { code: "KeyF", metaKey: true });
    await settleSearch();

    expect(event.defaultPrevented).toBe(false);
    expect(searchBar(pane)).toBeNull();
  });

  it("searches the selected page chat when the Home dock still owns input", async () => {
    const pane = await mountPagePane();
    chatInputOwnerForContext(pane.context).claim("dock");
    expect(pane.active).toBe(false);

    press(document.body, "f", { code: "KeyF", metaKey: true });
    await settleSearch();

    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
  });

  it("lets the Home dock search only when Cmd+F starts inside the dock", async () => {
    const dock = document.body.appendChild(document.createElement("section"));
    dock.className = "assistant-panel assistant-panel--home";
    const { pane } = createTestChatPane();
    pane.inputRegion = "dock";
    pane.active = true;
    dock.append(pane.element);
    await pane.updateComplete;
    chatInputOwnerForContext(pane.context).claim("dock");

    press(document.body, "f", { code: "KeyF", metaKey: true });
    await settleSearch();
    expect(searchBar(pane)).toBeNull();

    press(dock.appendChild(document.createElement("button")), "f", {
      code: "KeyF",
      metaKey: true,
    });
    await settleSearch();
    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
  });

  it.each(["Escape", "f"])(
    "returns focus to the clicked sidebar link on %s when the link never took focus",
    async (closeKey) => {
      const pane = await mountPagePane();
      const link = document.body.appendChild(document.createElement("a"));
      link.href = "#chat";
      link.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      expect(document.activeElement).toBe(document.body);

      press(document.body, "f", { code: "KeyF", metaKey: true });
      await settleSearch();
      await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));

      press(
        document.activeElement!,
        closeKey,
        closeKey === "f" ? { code: "KeyF", metaKey: true } : {},
      );
      await waitForSolid(() => {
        expect(searchBar(pane)).toBeNull();
        expect(document.activeElement).toBe(link);
      });
    },
  );

  it("returns focus to the sidebar link whose click opened the chat", async () => {
    const link = document.body.appendChild(document.createElement("a"));
    link.href = "#chat";
    link.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    const pane = await mountPagePane();

    press(document.body, "f", { code: "KeyF", metaKey: true });
    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
    press(document.activeElement!, "Escape");
    await waitForSolid(() => expect(document.activeElement).toBe(link));
  });

  it("returns focus to the sidebar link when opening its chat removes the clicked badge", async () => {
    const pane = await mountPagePane();
    const link = document.body.appendChild(document.createElement("a"));
    link.href = "#chat";
    const badge = link.appendChild(document.createElement("span"));
    badge.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    badge.remove();

    press(document.body, "f", { code: "KeyF", metaKey: true });
    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
    press(document.activeElement!, "Escape");
    await waitForSolid(() => expect(document.activeElement).toBe(link));
  });

  it.each(["dock", "page"] as const)(
    "leaves Cmd+F to the Home dock after a click on dock text, seen from the %s chat",
    async (region) => {
      const dock = document.body.appendChild(document.createElement("section"));
      dock.className = "assistant-panel assistant-panel--home";
      const title = dock.appendChild(document.createElement("span"));
      const { pane } = createTestChatPane();
      pane.inputRegion = region;
      pane.active = true;
      (region === "dock" ? dock : document.body).append(pane.element);
      await pane.updateComplete;
      chatInputOwnerForContext(pane.context).claim("dock");
      title.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));

      const event = press(document.body, "f", { code: "KeyF", metaKey: true });
      await settleSearch();

      expect(event.defaultPrevented).toBe(region === "dock");
      expect(searchBar(pane) !== null).toBe(region === "dock");
    },
  );

  it("searches the page chat after the Home dock is closed with a click", async () => {
    const pane = await mountPagePane();
    const dock = document.body.appendChild(document.createElement("section"));
    dock.className = "assistant-panel assistant-panel--home";
    dock
      .appendChild(document.createElement("button"))
      .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    dock.hidden = true;
    chatInputOwnerForContext(pane.context).claim("page");

    press(document.body, "f", { code: "KeyF", metaKey: true });
    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
  });
});

it("returns to the composer when the shortcut origin has been removed", async () => {
  const pane = createPane();
  const chat = expectDefined(pane.container.querySelector(".chat"), "chat shortcut owner");
  const trigger = chat.appendChild(document.createElement("button"));
  await pane.openSearch(undefined, trigger);
  trigger.remove();
  pane.search().dispatchEvent(escape());
  await waitForSolid(() => expect(document.activeElement).toBe(pane.composer));
  expect(pane.onClearReply).not.toHaveBeenCalled();
  expect(pane.onAbort).not.toHaveBeenCalled();
});

it("closes from the search button after its tooltip and restores focus without clearing reply or stopping", async () => {
  const pane = createPane();
  await pane.openSearch("unmatched query");
  const target = expectDefined(
    pane.container.querySelector<HTMLElement>(".agent-chat__search-bar button"),
    "search control",
  );
  target.focus();
  const tooltip = expectDefined(target.closest("openclaw-tooltip"), "search tooltip");
  await tooltip.updateComplete;
  expect(tooltip.hasAttribute("open")).toBe(true);
  target.dispatchEvent(escape());
  await Promise.resolve();
  expect(pane.search().value).toBe("unmatched query");
  expect(pane.onClearReply).not.toHaveBeenCalled();
  const event = escape();
  target.dispatchEvent(event);
  await Promise.resolve();

  expect(pane.container.querySelector(".agent-chat__search-bar")).toBeNull();
  expect(event.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(pane.composer);
  expect(pane.onClearReply).not.toHaveBeenCalled();
  expect(pane.onAbort).not.toHaveBeenCalled();
  await pane.openSearch();
  expect(pane.search().value).toBe("");
});

describe("per-pane chat presentation state", () => {
  it("uses the platform search shortcut on MacIntel without consuming text navigation", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const container = document.body.appendChild(createComposerContainer());
    try {
      renderChatInto(container);
      const composer = getComposerTextarea(container);
      composer.focus();
      for (const character of ["f", "а"]) {
        const navigationEvent = key(character, { code: "KeyF", ctrlKey: true });
        composer.dispatchEvent(navigationEvent);
        expect(navigationEvent.defaultPrevented).toBe(false);
        expect(container.querySelector(".agent-chat__search-bar")).toBeNull();
        expect(document.activeElement).toBe(composer);
        const event = key(character, { code: "KeyF", metaKey: true });

        composer.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        flush();
        await vi.dynamicImportSettled();
        await waitForSearchFocus(container);

        const closeEvent = key(character, { code: "KeyF", metaKey: true });
        document.activeElement?.dispatchEvent(closeEvent);
        expect(closeEvent.defaultPrevented).toBe(true);
        await waitForSolid(() => {
          expect(document.activeElement).toBe(composer);
          expect(container.querySelector(".agent-chat__search-bar")).toBeNull();
        });
        expect(getComposerTextarea(container)).toBe(composer);
      }
    } finally {
      container.remove();
    }
  });

  it("returns focus to the composer when the original target disappears", async () => {
    const container = document.body.appendChild(createComposerContainer());
    try {
      renderChatInto(container);
      const composer = getComposerTextarea(container);
      const transientTarget = document.createElement("button");
      const chat = container.querySelector<HTMLElement>(".chat");
      if (!chat) {
        throw new Error("expected chat section");
      }
      chat.append(transientTarget);
      transientTarget.focus();

      transientTarget.dispatchEvent(key("f", { code: "KeyF", ctrlKey: true }));
      flush();
      await vi.dynamicImportSettled();
      await waitForSearchFocus(container);

      transientTarget.remove();
      document.activeElement?.dispatchEvent(key("f", { code: "KeyF", ctrlKey: true }));
      await waitForSolid(() => expect(document.activeElement).toBe(composer));
      expect(container.querySelector(".agent-chat__search-bar")).toBeNull();
      expect(getComposerTextarea(container)).toBe(composer);
    } finally {
      container.remove();
    }
  });

  it("keeps search state and resets scoped to its pane", async () => {
    const paneA = createComposerContainer();
    const paneB = createComposerContainer();
    const selector = ".agent-chat__search-bar";
    const renderPane = (container: HTMLElement, paneId: string) =>
      renderChatInto(container, { paneId, draft: "", getDraft: () => "" });
    const open = async (container: HTMLElement, paneId: string) => {
      toggleTranscriptSearch(paneId);
      renderPane(container, paneId);
      await vi.dynamicImportSettled();
    };
    renderPane(paneA, "pane-a");
    renderPane(paneB, "pane-b");
    await open(paneA, "pane-a");
    expect(paneA.querySelector(selector)).not.toBeNull();
    expect(paneB.querySelector(selector)).toBeNull();
    await open(paneB, "pane-b");
    resetTranscriptSession("pane-a");
    renderPane(paneA, "pane-a");
    renderPane(paneB, "pane-b");
    expect(paneA.querySelector(selector)).toBeNull();
    expect(paneB.querySelector(selector)).not.toBeNull();
  });
});

describe("Mac app search shortcut outside the chat", () => {
  const setMacApp = () => {
    Object.assign(window, { __OPENCLAW_NATIVE_WEB_CHROME__: true });
    document.documentElement.classList.add("openclaw-native-macos");
  };
  const mountPane = async () => {
    const { pane } = createTestChatPane();
    pane.active = true;
    document.body.append(pane.element);
    await pane.updateComplete;
    return pane;
  };
  const pressSearch = async (
    target: EventTarget,
    event = key("f", { code: "KeyF", metaKey: true }),
  ) => {
    target.dispatchEvent(event);
    flush();
    await vi.dynamicImportSettled();
    return event;
  };
  const searchInput = (pane: HTMLElement) =>
    pane.querySelector('.agent-chat__search-bar input[type="text"]');
  let releaseModal: (() => void) | undefined;

  beforeEach(() => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  });

  afterEach(() => {
    releaseModal?.();
    releaseModal = undefined;
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
    document.documentElement.classList.remove("openclaw-native-macos");
  });

  it("opens the chat search on Cmd+F from outside the chat in the Mac app", async () => {
    setMacApp();
    const pane = await mountPane();
    const sidebarItem = document.body.appendChild(document.createElement("button"));
    sidebarItem.focus();

    const event = await pressSearch(sidebarItem);

    expect(event.defaultPrevented).toBe(true);
    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
  });

  it("leaves Cmd+F from outside the chat to the browser outside the Mac app", async () => {
    const pane = await mountPane();

    const event = await pressSearch(document.body);

    expect(event.defaultPrevented).toBe(false);
    expect(pane.querySelector(".agent-chat__search-bar")).toBeNull();
  });

  it("toggles the search only once when Cmd+F comes from inside the chat", async () => {
    setMacApp();
    const pane = await mountPane();
    const composer = getComposerTextarea(pane);
    composer.focus();

    await pressSearch(composer);
    await waitForSolid(() => expect(document.activeElement).toBe(searchInput(pane)));
    await pressSearch(document.activeElement!);

    await waitForSolid(() => {
      expect(pane.querySelector(".agent-chat__search-bar")).toBeNull();
      expect(document.activeElement).toBe(composer);
    });
  });

  it.each<[string, (pane: TestChatPane, event: KeyboardEvent) => void]>([
    ["the pane is inactive", (pane) => (pane.active = false)],
    ["the pane is hidden", (pane) => (pane.presented = false)],
    [
      "a chat switch is leaving the pane",
      (pane) => pane.element.toggleAttribute("data-outgoing", true),
    ],
    ["another control already handled the key", (_pane, event) => event.preventDefault()],
    [
      "a modal is open",
      () => {
        const modal = document.body.appendChild(document.createElement("div"));
        modal.setAttribute("aria-modal", "true");
        releaseModal = registerModalSurface(modal);
      },
    ],
  ])("does not open the chat search from outside the chat when %s", async (_name, prepare) => {
    setMacApp();
    const pane = await mountPane();
    const event = key("f", { code: "KeyF", metaKey: true });
    prepare(pane, event);

    await pressSearch(document.body, event);

    expect(pane.querySelector(".agent-chat__search-bar")).toBeNull();
  });
});
