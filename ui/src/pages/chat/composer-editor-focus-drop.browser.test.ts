import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { createDeferred } from "../../../../test/helpers/promise.js";
import "../../test-helpers/load-styles.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { composerInputHasFocus } from "../../lib/composer-input.ts";
import { runSessionNavigationIntent } from "../../lib/sessions/navigation-handoff.ts";
import {
  createGatewayBrowserClientFixture,
  createSessionContext,
} from "./chat-application-context.test-support.ts";
import {
  composerFixture,
  mention,
  resetMentionComposerFixture,
} from "./chat-composer-mentions.test-support.ts";
import { CHAT_ROUTE_READY_EVENT } from "./chat-history-events.ts";
import { ChatPageRetainedSessions } from "./chat-page-retained-sessions.ts";
import { focusBrowserAnnotationComposerAfterUpdate } from "./chat-pane-browser-annotation.ts";
import { registerChatPane } from "./chat-pane-elements.ts";
import { focusChatComposerFromKeydown } from "./chat-pane-shared.ts";
import type { ChatComposerState } from "./components/chat-composer-types.ts";
import { RouteDraftComposerFocus } from "./route-draft-focus-handoff.ts";
import type { SidebarBinding } from "./sidebar-draft.ts";
import { singlePaneLayout } from "./split-layout.ts";

afterEach(resetMentionComposerFixture);

function sidebarFixture(context?: ApplicationContext) {
  const host = document.createElement("div");
  const link = document.createElement("a");
  link.href = "#destination";
  document.body.append(host, link);
  const originalHref = location.href;
  const originalState: unknown = history.state;
  let publishedHref = originalHref;
  let layout = singlePaneLayout("column", "pane", "agent:main:a");
  const retained = new ChatPageRetainedSessions(host, {
    context: () => context,
    presented: () => true,
    routeHref: () => publishedHref,
    layout: () => layout,
    narrow: () => false,
    selectReplacement: vi.fn(),
    adoptNavigation: vi.fn(),
  });
  retained.connect();
  onTestFinished(() => {
    retained.disconnect();
    history.replaceState(originalState, "", originalHref);
    host.remove();
    link.remove();
  });
  function settle(sessionKey: string) {
    publishedHref = location.href;
    layout = singlePaneLayout("column", "pane", sessionKey);
    retained.settleRoute({ sessionKey });
  }
  return { host, link, retained, settle };
}

it.each([
  ["ab", "before ab after", 9, false],
  ["a{Enter}b", "before ab after", 9, false],
  ["a", "before a語 after", 9, false],
  ["a{Shift>}{Enter}{/Shift}b", "before a\nb after", 10, false],
  ["ab", "@Alex ab", 8, true],
  ["cancel-preedit", "before old after", 7, false],
  ["x{Backspace}", "before  after", 7, false],
] as const)(
  "hands sidebar edits (%s) only to the settled retained composer",
  async (keys, expected, caret, rich) => {
    const context = createSessionContext(createGatewayBrowserClientFixture());
    Object.assign(context.theme.settings, { chatSendShortcut: "enter" });
    const { host, link, retained, settle } = sidebarFixture(context);
    const editor = rich ? await fixture("chat", true) : undefined;
    function mount(sessionKey: string, value: string, existing?: typeof editor) {
      const composerElement =
        existing?.input ?? Object.assign(document.createElement("textarea"), { value });
      const pane = Object.assign(document.createElement("div"), {
        paneId: "pane",
        sessionKey,
        composerElement,
      });
      pane.append(existing?.container ?? composerElement);
      host.append(pane);
      onTestFinished(registerChatPane(pane));
      retained.retain([{ id: "pane", sessionKey }]);
      return composerElement;
    }
    const original = editor?.draft ?? "before old after";
    const target = mount("agent:main:b", original, editor);
    const source = mount("agent:main:a", "origin");
    target.setSelectionRange(rich ? 6 : 7, rich ? 6 : 10);
    function preview() {
      link.focus();
      runSessionNavigationIntent(link, {
        sessionKey: "agent:main:b",
        face: "chat",
        commit: () => true,
      });
    }
    preview();
    await userEvent.keyboard("x");
    preview();
    if (keys === "cancel-preedit") {
      link.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      const field = document.activeElement;
      if (!(field instanceof HTMLTextAreaElement) || field === target) {
        throw new Error("Expected retained capture field");
      }
      startPreedit(field);
      field.blur();
      settle("agent:main:b");
      expect(target.value).toBe(original);
      expect([target.selectionStart, target.selectionEnd]).toEqual([7, 10]);
      expect(composerInputHasFocus(target)).toBe(false);
      expect(source.value).toBe("origin");
      return;
    }
    await userEvent.keyboard(keys);
    expect(target.value).toBe(original);
    if (keys === "a") {
      const field = document.activeElement;
      if (!(field instanceof HTMLTextAreaElement)) {
        throw new Error("Expected retained capture field");
      }
      startPreedit(field);
      settle("agent:main:b");
      expect(document.activeElement).toBe(field);
      expect(target.value).toBe(original);
      field.value = "a語";
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }));
      await expect.poll(() => target.value).toBe(expected);
    } else {
      settle("agent:main:b");
    }
    expect(target.value).toBe(expected);
    editor?.expectValue(expected, [mention("alex-one", 0, 5)]);
    expect(composerInputHasFocus(target)).toBe(true);
    expect([target.selectionStart, target.selectionEnd]).toEqual([caret, caret]);
    expect(source.value).toBe("origin");
  },
);

function coldSidebarFixture(context?: ApplicationContext) {
  const { host, link, retained, settle } = sidebarFixture(context);
  function mount(sessionKey: string, initial = "", shell?: HTMLDivElement) {
    const composerElement = document.createElement("textarea");
    composerElement.value = initial;
    const restoring = createDeferred();
    const composer: Pick<ChatComposerState, "composerTextarea" | "sidebarInput"> = {
      composerTextarea: composerElement,
    };
    const publishInput = vi.fn<(value: string) => void>();
    composerElement.addEventListener("beforeinput", () =>
      composer.sidebarInput?.rememberBaseline(),
    );
    composerElement.addEventListener("input", () => {
      if (!composer.sidebarInput?.capture(composerElement)) {
        publishInput(composerElement.value);
      }
    });
    const pane = Object.assign(shell ?? document.createElement("div"), {
      paneId: "pane",
      sessionKey,
      presented: true,
      composerElement,
      composerRestoring: restoring.promise,
      captureDraftInsertion: (pending?: SidebarBinding) => {
        pending?.draft.bind(composer, pending.flush);
        return (prefix: string, edit?: { original: string; value: string }) => {
          if (edit?.original) {
            expect(composerElement.value).toBe(edit.original);
          }
          const offset = edit?.original ? 0 : composerElement.value.length;
          const text = prefix + (edit?.value ?? "");
          composerElement.setRangeText(text, offset, composerElement.value.length, "end");
          return offset;
        };
      },
    });
    pane.append(composerElement);
    if (!shell) {
      host.append(pane);
      onTestFinished(registerChatPane(pane));
    }
    retained.retain([{ id: "pane", sessionKey }]);
    pane.dispatchEvent(new Event(CHAT_ROUTE_READY_EVENT, { bubbles: true }));
    return { input: composerElement, restoring, pane, composer, publishInput };
  }
  let outgoing = mount("agent:main:a").input;
  outgoing.value = "origin";
  const origin = outgoing;
  const redirect = (event: KeyboardEvent) => focusChatComposerFromKeydown(host, event, outgoing);
  document.addEventListener("keydown", redirect, true);
  onTestFinished(() => document.removeEventListener("keydown", redirect, true));
  function navigate(sessionKey: string) {
    link.focus();
    const commit = vi.fn(() => {
      history.replaceState(null, "", `#${sessionKey}`);
      return true;
    });
    runSessionNavigationIntent(link, { face: "chat", sessionKey, commit });
    expect(commit).toHaveBeenCalledOnce();
  }
  function publish(sessionKey: string, initial = "", shell?: HTMLDivElement) {
    settle(sessionKey);
    const mounted = mount(sessionKey, initial, shell);
    outgoing = mounted.input;
    return mounted;
  }
  return { navigate, publish, settle, origin, host, retained, link };
}

it.each(["same", "replacement"])(
  "keeps typing for a retained pane awaiting its first editor: %s shell",
  async (mode) => {
    const { host, link, retained, publish, origin } = coldSidebarFixture();
    const sessionKey = "agent:main:b";
    const shell = Object.assign(document.createElement("div"), {
      paneId: "pane",
      sessionKey,
      presented: false,
    });
    host.append(shell);
    const unregister = registerChatPane(shell);
    onTestFinished(unregister);
    retained.retain([{ id: "pane", sessionKey }]);
    link.focus();
    const commit = vi.fn(() => {
      history.replaceState(null, "", `#${sessionKey}`);
      return true;
    });
    runSessionNavigationIntent(link, { face: "chat", sessionKey, commit });
    await expect.poll(() => commit.mock.calls.length).toBe(1);
    await userEvent.keyboard("bravo");
    if (mode === "replacement") {
      unregister();
      shell.remove();
    }
    const b = publish(sessionKey, "saved: ", mode === "same" ? shell : undefined);
    expect(b.pane === shell).toBe(mode === "same");
    expect(b.composer.sidebarInput).toBeDefined();
    b.restoring.resolve();
    await expect.poll(() => b.input.value).toBe("saved: bravo");
    expect([b.input.selectionStart, b.input.selectionEnd]).toEqual([12, 12]);
    expect(origin.value).toBe("origin");
    expect(b.publishInput).not.toHaveBeenCalled();
  },
);

it.each(["enter", "modifier-enter"] as const)(
  "keeps the configured %s send shortcut out of provisional text",
  async (chatSendShortcut) => {
    const context = createSessionContext(createGatewayBrowserClientFixture());
    Object.assign(context.theme.settings, { chatSendShortcut });
    const { navigate, publish, origin } = coldSidebarFixture(context);
    navigate("agent:main:b");
    await userEvent.keyboard("a");
    const field = document.activeElement;
    if (!(field instanceof HTMLTextAreaElement)) {
      throw new Error("Expected sidebar capture field");
    }
    const enter = (options: KeyboardEventInit) =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }),
      );
    expect(enter({ ctrlKey: true })).toBe(false);
    expect(enter({ metaKey: true })).toBe(false);
    expect(enter({ shiftKey: true })).toBe(true);
    expect(enter({ isComposing: true })).toBe(true);
    await userEvent.keyboard("{Enter}b{Shift>}{Enter}{/Shift}c");
    const b = publish("agent:main:b");
    b.restoring.resolve();
    const expected = chatSendShortcut === "enter" ? "ab\nc" : "a\nb\nc";
    await expect.poll(() => b.input.value).toBe(expected);
    expect(origin.value).toBe("origin");
  },
);

it.each(["insertFromPaste", "insertCompositionText"])(
  "retires a bound capture before %s without a keydown or route publication",
  async (inputType) => {
    const context = createSessionContext(createGatewayBrowserClientFixture());
    const { navigate, publish, host } = coldSidebarFixture(context);
    navigate("agent:main:b");
    await userEvent.keyboard("old");
    const b = publish("agent:main:b");
    expect(b.composer.sidebarInput).toBeDefined();
    context.publishGatewaySnapshot({ ...context.gateway.snapshot, hello: null });
    expect(b.composer.sidebarInput).toBeUndefined();
    expect(host.querySelector(":scope > textarea")).toBeNull();
    b.input.focus();
    b.input.value = "new";
    b.input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType, data: "new" }));
    expect(b.publishInput).toHaveBeenCalledWith("new");
    b.restoring.resolve();
    await b.restoring.promise;
    expect(b.input.value).toBe("new");
  },
);

function startPreedit(input: HTMLTextAreaElement) {
  input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  input.setRangeText("preedit", input.selectionStart, input.selectionEnd, "end");
  input.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      inputType: "insertCompositionText",
      isComposing: true,
    }),
  );
}

it("leaves unrelated keys and focused editors alone during IME-first capture", () => {
  const { navigate, origin, link } = coldSidebarFixture();
  navigate("agent:main:b");
  for (const init of [
    { key: "Unidentified" },
    { key: "ArrowDown", keyCode: 229 },
    { key: "Process", keyCode: 229, ctrlKey: true },
  ]) {
    link.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true }));
    expect(document.activeElement).toBe(link);
  }
  origin.focus();
  origin.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Process", keyCode: 229, bubbles: true }),
  );
  expect(document.activeElement).toBe(origin);
  expect(origin.value).toBe("origin");
});

it.each(["commit", "blur", "back"])(
  "waits for temporary field composition through cold restoration: %s",
  async (action) => {
    const { navigate, publish, origin } = coldSidebarFixture();
    navigate("agent:main:b");
    await userEvent.keyboard("ab");
    const field = document.activeElement;
    if (!(field instanceof HTMLTextAreaElement)) {
      throw new Error("Expected temporary field");
    }
    startPreedit(field);
    const b = publish("agent:main:b");
    b.input.value = "saved: ";
    b.restoring.resolve();
    await b.restoring.promise;
    await Promise.resolve();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("abpreedit");
    expect(b.input.value).toBe("saved: ");
    if (action === "blur") {
      field.blur();
    } else {
      if (action === "back") {
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
      field.value = "ab語";
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }));
    }
    await expect.poll(() => field.isConnected).toBe(false);
    const suffix = action === "commit" ? "ab語" : action === "blur" ? "ab" : "";
    expect(b.input.value).toBe(`saved: ${suffix}`);
    expect(origin.value).toBe("origin");
  },
);

it.each(["before", "after"])("keeps tab text painted %s binding on resume", async (paint) => {
  const { navigate, publish, retained, settle } = coldSidebarFixture();
  const key = "agent:main:b";
  navigate(key);
  const b = publish(key, paint === "before" ? "abcd" : "");
  if (paint === "after") {
    expect(b.composer.sidebarInput).toBeDefined();
    b.input.value = "abcd";
  }
  for (const [start, text, expected] of [
    [1, "X", "aXcd"],
    [3, "Y", "aXcY"],
  ] as const) {
    b.input.focus();
    b.input.setSelectionRange(start, start + 1);
    await userEvent.keyboard(text);
    history.replaceState(null, "", "#settings");
    retained.suspend();
    history.replaceState(null, "", `#${key}`);
    settle(key);
    expect(b.input.value).toBe(expected);
    expect([b.input.selectionStart, b.input.selectionEnd]).toEqual([start + 1, start + 1]);
  }
  b.restoring.resolve();
  await expect.poll(() => b.composer.sidebarInput).toBeUndefined();
  expect(b.input.value).toBe("aXcY");
  expect(b.input.selectionStart).toBe(4);
  expect(b.publishInput).not.toHaveBeenCalled();
});

it("keeps the parked B edit while C takes input and B restores in the background", async () => {
  const { navigate, publish, settle, origin } = coldSidebarFixture();
  navigate("agent:main:b");
  await userEvent.keyboard("bravo");
  const b = publish("agent:main:b");
  navigate("agent:main:c");
  await userEvent.keyboard("charlie");
  b.pane.presented = false;
  const c = publish("agent:main:c");
  b.input.value = "saved: ";
  b.restoring.resolve();
  await b.restoring.promise;
  expect(composerInputHasFocus(b.input)).toBe(false);
  c.restoring.resolve();
  await expect.poll(() => composerInputHasFocus(c.input)).toBe(true);
  history.replaceState(null, "", "#agent:main:b");
  b.pane.presented = true;
  settle("agent:main:b");
  expect([origin.value, b.input.value, c.input.value]).toEqual([
    "origin",
    "saved: bravo",
    "charlie",
  ]);
});

it("captures C after B advances history before route publication", async () => {
  const { navigate, publish, origin } = coldSidebarFixture();
  navigate("agent:main:b");
  navigate("agent:main:c");
  await userEvent.keyboard("charlie");
  const c = publish("agent:main:c");
  c.restoring.resolve();
  await expect.poll(() => c.input.value).toBe("charlie");
  expect(origin.value).toBe("origin");
});

it("keeps accepting cold keys past the retained visual timeout until editor takeover", async () => {
  const { navigate, publish, origin, host } = coldSidebarFixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  navigate("agent:main:b");
  await userEvent.keyboard("ab");
  await vi.advanceTimersByTimeAsync(5_001);
  vi.useRealTimers();
  expect(document.activeElement).toBe(host.querySelector(":scope > textarea"));
  await userEvent.keyboard("x");
  expect(origin.value).toBe("origin");
  const b = publish("agent:main:b");
  b.restoring.resolve();
  await expect.poll(() => b.input.value).toBe("abx");
  await expect.poll(() => composerInputHasFocus(b.input)).toBe(true);
  expect(host.querySelector(":scope > textarea")).toBeNull();
});

it("does not expire accepted edits with the visual preview timeout", async () => {
  const { navigate, publish } = coldSidebarFixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  navigate("agent:main:b");
  await userEvent.keyboard("ab");
  const b = publish("agent:main:b");
  await vi.advanceTimersByTimeAsync(5_001);
  vi.useRealTimers();
  b.input.value = "saved: ";
  b.restoring.resolve();
  await expect.poll(() => b.input.value).toBe("saved: ab");
});

it("places captured text before newer direct edits and keeps the caret", async () => {
  const { navigate, publish } = coldSidebarFixture();
  navigate("agent:main:b");
  await userEvent.keyboard("ab");
  const b = publish("agent:main:b");
  b.input.focus();
  expect(b.input.value).toBe("ab");
  expect([b.input.selectionStart, b.input.selectionEnd]).toEqual([2, 2]);
  await userEvent.keyboard("cd");
  expect(b.input.value).toBe("abcd");
  expect(b.composer.sidebarInput).toBeDefined();
  b.restoring.resolve();
  await expect.poll(() => b.composer.sidebarInput).toBeUndefined();
  expect(b.input.value).toBe("abcd");
  expect([b.input.selectionStart, b.input.selectionEnd]).toEqual([4, 4]);
});

it("lets Backspace and selection edit captured typing before restoration", async () => {
  const { navigate, publish, origin } = coldSidebarFixture();
  navigate("agent:main:b");
  await userEvent.keyboard("ab");
  const b = publish("agent:main:b");
  b.input.focus();
  await userEvent.keyboard("{Backspace}");
  expect(b.input.value).toBe("a");
  b.input.select();
  await userEvent.keyboard("X");
  expect(b.input.value).toBe("X");
  b.restoring.resolve();
  await expect.poll(() => b.composer.sidebarInput).toBeUndefined();
  expect(b.input.value).toBe("X");
  expect([b.input.selectionStart, b.input.selectionEnd]).toEqual([1, 1]);
  expect(b.publishInput).not.toHaveBeenCalled();
  expect(origin.value).toBe("origin");
});

it.each(["resume", "close", "delete"])(
  "handles a suspended pre-mount destination on %s without a new sidebar click",
  async (action) => {
    const { navigate, publish, origin, retained, host } = coldSidebarFixture();
    const key = "agent:main:b";
    navigate(key);
    await userEvent.keyboard("ab");
    history.replaceState(null, "", "#settings");
    retained.suspend();
    expect(host.querySelector(":scope > textarea")).toBeNull();
    if (action === "close") {
      retained.discardPane("pane");
    } else if (action === "delete") {
      retained.removeSession("pane", key, "agent:main:a");
    }
    history.replaceState(null, "", `#${key}`);
    const b = publish(key);
    b.input.value = "saved: ";
    b.restoring.resolve();
    await b.restoring.promise;
    expect(b.input.value).toBe(action === "resume" ? "saved: ab" : "saved: ");
    expect(origin.value).toBe("origin");
  },
);

it("cancels a pending capture on Back without reclaiming focus", async () => {
  const { navigate, publish } = coldSidebarFixture();
  navigate("agent:main:d");
  await userEvent.keyboard("cancel");
  const pending = publish("agent:main:d");
  window.dispatchEvent(new PopStateEvent("popstate"));
  pending.restoring.resolve();
  await pending.restoring.promise;
  await Promise.resolve();
  expect(pending.input.value).toBe("");
  expect(composerInputHasFocus(pending.input)).toBe(false);
});

async function fixture(kind: "chat" | "new-session", rich: boolean) {
  const draft = rich ? "@Alex " : "hello ";
  const f = composerFixture(kind, draft, rich ? [mention("alex-one", 0, 5)] : []);
  vi.useRealTimers();
  if (rich) {
    await vi.dynamicImportSettled();
    await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
  }
  const input = f.query("textarea") as HTMLTextAreaElement;
  const content = f.query(rich ? '[data-composer-editor="true"]' : "textarea") as HTMLElement;
  return { ...f, draft, input, content };
}

it.each([false, true])("keeps dropped files as attachments with rich=%s", async (rich) => {
  const f = await fixture("new-session", rich);
  const transfer = new DataTransfer();
  transfer.items.add(new File(["FILE_CONTENT"], "audit.txt", { type: "text/plain" }));
  const rect = f.content.getBoundingClientRect();
  f.content.dispatchEvent(
    new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientX: rect.left + 4,
      clientY: rect.top + 4,
    }),
  );
  // The first attachment lazily loads its preview; cold Vite compilation is not file-read time.
  await vi.dynamicImportSettled();
  await expect.poll(() => f.container.textContent).toContain("audit.txt");
  expect(f.value().draft).toBe(f.draft);
});

it.each(["chat", "new-session"] as const)(
  "still accepts ordinary text dropped into the rich %s composer",
  async (kind) => {
    const f = await fixture(kind, true);
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "Dropped words ");
    const rect = f.content.getBoundingClientRect();
    f.content.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: rect.left + 4,
        clientY: rect.top + 4,
      }),
    );
    await expect.poll(() => f.value().draft).toContain("Dropped words ");
    expect(f.value().draft).toContain("@Alex");
  },
);

it.each([false, true])(
  "transfers typing focus to the visible composer with rich=%s",
  async (rich) => {
    const f = await fixture("chat", rich);
    const chrome = document.createElement("button");
    chrome.textContent = "Outside composer";
    f.container.append(chrome);
    const transfer = (event: KeyboardEvent) =>
      focusChatComposerFromKeydown(f.container, event, f.input);
    f.container.addEventListener("keydown", transfer, true);
    onTestFinished(() => f.container.removeEventListener("keydown", transfer, true));
    await userEvent.click(chrome);
    await userEvent.keyboard("x");
    expect(composerInputHasFocus(f.input)).toBe(true);
    expect(f.value().draft).toContain("x");
  },
);

it.each([false, true])(
  "returns annotation focus to the visible composer with rich=%s",
  async (rich) => {
    const f = await fixture("chat", rich);
    const other = document.createElement("button");
    f.container.append(other);
    await userEvent.click(other);
    focusBrowserAnnotationComposerAfterUpdate({
      composer: () => f.input,
      updateComplete: Promise.resolve(),
    });
    await Promise.resolve();
    expect(composerInputHasFocus(f.input)).toBe(true);
  },
);

it("keeps route handoff focus through composer replacement but yields to another control", async () => {
  const f = await fixture("chat", true);
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const sessionKey = "agent:main:focus-handoff";
  const pane = Object.assign(document.createElement("section"), {
    active: true,
    sessionKey,
    composerElement: f.input,
  });
  f.container.before(pane);
  pane.append(f.container);
  onTestFinished(registerChatPane(pane));
  onTestFinished(() => pane.remove());
  const handoff = new RouteDraftComposerFocus(pane);
  onTestFinished(() => handoff.dispose());
  const source = { sessionKey, focusComposer: true, draft: "initial" };
  handoff.beforeDraftCleanup(source);
  handoff.rendered({ sessionKey }, sessionKey, null);
  expect(composerInputHasFocus(f.input)).toBe(true);
  const replacement = document.createElement("textarea");
  pane.append(replacement);
  pane.composerElement = replacement;
  await vi.advanceTimersByTimeAsync(250);
  expect(document.activeElement).toBe(replacement);
  const other = document.createElement("button");
  pane.append(other);
  other.focus();
  pane.composerElement = f.input;
  await vi.advanceTimersByTimeAsync(250);
  expect(document.activeElement).toBe(other);
});
