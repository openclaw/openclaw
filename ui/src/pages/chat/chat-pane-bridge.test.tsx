/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { adoptBootComposer, retireBootComposer } from "../../app/boot-composer.ts";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings } from "../../app/settings.ts";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { storageTargetForGateway, writeStoredOutboxStore } from "../../lib/chat/outbox-store.ts";
import { runSessionNavigationIntent } from "../../lib/sessions/navigation-handoff.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createMockBoardProvider } from "../../test-helpers/board-provider.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  createComposerContainer,
  createComposerProps,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { ChatPageRetainedSessions } from "./chat-page-retained-sessions.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import type { ChatPaneProps } from "./chat-pane.tsx";
import "./chat-pane.tsx";
import { discardPrewarmedChatSnapshot, prewarmChatSnapshot } from "./chat-snapshot-prewarm.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import * as snapshotDatabase from "./session-snapshot-database.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "./session-snapshot-record.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
import { SidebarDraft, type SidebarInsertion } from "./sidebar-draft.ts";
import { singlePaneLayout } from "./split-layout.ts";

function mountedFixture(
  id: string,
  row: Partial<Parameters<typeof createMountedPanes>[0][number]> = {},
) {
  installTranscriptDomMocks();
  onTestFinished(resetTranscriptTestDom);
  const sessionKey = `agent:main:${id}`;
  const fixture = createMountedPanes([
    { key: sessionKey, kind: "direct", sessionId: id, updatedAt: 1, ...row },
  ]);
  return {
    ...fixture,
    sessionKey,
    render: (props: Partial<ChatPaneProps> = {}) =>
      mountPane(fixture.context, { paneId: id, sessionKey, ...props }),
  };
}

function mountPane(context: ApplicationContext, props: Partial<ChatPaneProps>) {
  const container = document.body.appendChild(createApplicationContextProvider(context));
  const pane = Object.assign(document.createElement("openclaw-chat-pane"), props);
  container.append(pane);
  onTestFinished(() => container.remove());
  return { container, pane };
}

const composerSelector = ".agent-chat__composer-combobox textarea";

// Some jsdom runtimes lack the ES2026 decoder used by the attachment store.
// Decode the actual data URL bytes; leave the production Blob path intact.
function installDraftDecoderIfMissing() {
  if (typeof Uint8Array.fromBase64 === "function") {
    return;
  }
  const previous = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  Object.defineProperty(Uint8Array, "fromBase64", {
    configurable: true,
    value: (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0)),
  });
  onTestFinished(() => {
    if (previous) {
      Object.defineProperty(Uint8Array, "fromBase64", previous);
    } else {
      Reflect.deleteProperty(Uint8Array, "fromBase64");
    }
  });
}

it("records a late controlled tab paint before an input-only editor transaction", () => {
  const container = document.body.appendChild(createComposerContainer());
  const props = createComposerProps();
  const composer = getChatComposerState(props.paneId);
  const draft = new SidebarDraft("pane", "agent:main:b", undefined, () => undefined);
  onTestFinished(() => {
    draft.unbind();
    container.remove();
  });
  renderComposerInto(container, props);
  const input = expectDefined(composer.composerTextarea, "empty editor");
  expect(input.value).toBe("");
  draft.bind(composer, vi.fn());
  expect(draft.bound).toBe(true);
  renderComposerInto(container, { ...props, draft: "abcd" });
  flush();
  expect(composer.composerTextarea).toBe(input);
  expect(input.value).toBe("abcd");
  input.value = "abcdX";
  input.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText", data: "X" }),
  );
  draft.unbind();
  const insert = vi.fn<SidebarInsertion>(() => 0);
  draft.apply(insert);
  expect(insert).toHaveBeenCalledWith("", { original: "abcd", value: "abcdX" });
});

it.each(["cold", "retained"])(
  "takes over a late tab paint in an already focused editor before input-only typing: %s",
  (source) => {
    const container = document.body.appendChild(createComposerContainer());
    const props = createComposerProps();
    const composer = getChatComposerState(props.paneId);
    const draft = new SidebarDraft("pane", "agent:main:b", undefined, () => undefined);
    onTestFinished(() => {
      draft.unbind();
      container.remove();
    });
    renderComposerInto(container, props);
    const input = expectDefined(composer.composerTextarea, "empty editor");
    input.focus();
    expect(document.activeElement).toBe(input);
    const field = document.createElement("textarea");
    field.value = "X";
    field.setSelectionRange(1, 1);
    const capture = vi.fn<() => void>();
    if (source === "retained") {
      capture.mockImplementationOnce(() => draft.append(field, { value: "", start: 0, end: 0 }));
    } else {
      draft.append(field);
    }
    draft.bind(composer, capture);
    renderComposerInto(container, { ...props, draft: "abcd" });
    flush();
    expect(input.value).toBe("abcdX");
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);
    input.setRangeText("Y", input.selectionStart, input.selectionEnd, "end");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "Y" }));
    draft.unbind();
    const insert = vi.fn<SidebarInsertion>(() => 0);
    draft.apply(insert);
    expect(insert).toHaveBeenCalledWith("", { original: "abcd", value: "abcdXY" });
  },
);

it.each(["backspace", "replacement", "ime"])(
  "rebases a late controlled seed once with a live selection: %s",
  (action) => {
    const container = document.body.appendChild(createComposerContainer());
    const props = createComposerProps();
    const composer = getChatComposerState(props.paneId);
    const draft = new SidebarDraft("pane", "agent:main:b", undefined, () => undefined);
    onTestFinished(() => {
      draft.unbind();
      container.remove();
    });
    renderComposerInto(container, props);
    const input = expectDefined(composer.composerTextarea, "empty editor");
    const field = document.createElement("textarea");
    field.value = "abc";
    field.setSelectionRange(3, 3);
    draft.append(field);
    draft.bind(composer, vi.fn());
    input.focus();
    expect(input.value).toBe("abc");
    const edit = (text: string) => {
      const inputType = text ? "insertText" : "deleteContentBackward";
      const init = { bubbles: true, inputType, data: text || null };
      const before = new InputEvent("beforeinput", { ...init, cancelable: true });
      expect(input.dispatchEvent(before)).toBe(true);
      const start = input.selectionStart - (text ? 0 : 1);
      input.setRangeText(text, start, input.selectionEnd, "end");
      input.dispatchEvent(new InputEvent("input", init));
    };
    const seed = () => {
      renderComposerInto(container, { ...props, draft: "tab:" });
      flush();
      expect(composer.composerTextarea).toBe(input);
    };
    if (action === "ime") {
      input.setSelectionRange(1, 2);
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.setRangeText("preedit", 1, 2, "end");
      input.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertCompositionText",
          isComposing: true,
        }),
      );
      seed();
      expect(input.value).toBe("apreeditc");
      input.setRangeText("語", 1, 8, "select");
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }));
      flush();
    } else {
      if (action === "backspace") {
        edit("");
      } else {
        input.setSelectionRange(1, 2);
        edit("X");
      }
      input.setSelectionRange(1, 2);
      seed();
    }
    const edited = action === "backspace" ? "ab" : action === "ime" ? "a語c" : "aXc";
    expect(input.value).toBe(`tab:${edited}`);
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 6]);
    edit("Y");
    seed();
    const value = action === "backspace" ? "tab:aY" : "tab:aYc";
    expect(input.value).toBe(value);
    expect([input.selectionStart, input.selectionEnd]).toEqual([6, 6]);
    draft.unbind();
    const insert = vi.fn<SidebarInsertion>(() => 0);
    expect(draft.apply(insert)).toMatchObject({ selectionStart: 6, selectionEnd: 6 });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith("", { original: "tab:", value });
  },
);

const sidebarScenarios = [
  "control",
  "direct",
  "ime-commit",
  "ime-blur",
  "ime-commit-before-restore",
  "ime-blur-before-restore",
  "saved-suffix",
  "input-only",
  "unrelated-emoji",
  "selection",
  "before-mount",
  "dock-during-restore",
  "dock-key-during-restore",
  "cold-empty-delete",
  "retained-empty-delete",
  "retained-empty-direct",
  "retained-pending-selection",
  "retained-pending-identical",
  "retained-pending-unrelated",
  "prefix-selection",
  "cancel-return",
  "parked-cancel-preedit",
  "parked-cancel-return",
  "first-Process",
  "first-Unidentified",
  "retained-before-mount",
  "parked-direct-return",
  "parked-identical-before-focus",
  "parked-selection-move",
  "parked-identical-selection",
  "parked-focused-input-only",
  "saved-early-append",
  "reentry",
  "suspend",
  "suspend-before-edit",
  "scope-loss",
  "disconnect",
];

it.each(sidebarScenarios)(
  "shows sidebar edits with durable text and bytes before history resolves: %s",
  async (scenario) => {
    installDraftDecoderIfMissing();
    installTranscriptDomMocks();
    onTestFinished(resetTranscriptTestDom);
    vi.stubGlobal("sessionStorage", createStorageMock());
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const id = `sidebar-hydration-${scenario.toLowerCase()}`;
    const sessionKey = `agent:main:${id}`;
    const row = { key: sessionKey, kind: "direct" as const, sessionId: id, updatedAt: 1 };
    const historyGate = createDeferred();
    const held = vi.fn(async () => {
      await historyGate.promise;
      return { messages: [], sessionInfo: row, sessionId: id };
    });
    const send = vi.fn();
    const { context } = createMountedPanes([row], "main", undefined, {
      "chat.startup": held,
      "chat.history": held,
      "chat.send": send,
    });
    type ReadResult = Awaited<ReturnType<typeof draftStore.readDurableComposerDraft>>;
    const pending = createDeferred<ReadResult>();
    vi.spyOn(draftStore, "prepareDurableComposerRecovery").mockResolvedValue({
      status: "ready",
      entries: [],
    });
    const tabKey = storedChatOutboxScopeKey({ sessionKey, agentId: "main" });
    const scopeKey = `chat:v3:${tabKey}`;
    const retainedEmpty = scenario.startsWith("retained-empty-");
    const erasePrefix = scenario.endsWith("-empty-delete");
    const retainedUnrelated = scenario === "retained-pending-unrelated";
    const retainedIdentical = scenario === "retained-pending-identical" || retainedUnrelated;
    const retainedPending = scenario === "retained-pending-selection" || retainedIdentical;
    const prefixSelection = scenario === "prefix-selection";
    const savedSuffix = scenario === "saved-suffix";
    const inputOnly = scenario === "input-only";
    const unrelatedEmoji = scenario === "unrelated-emoji";
    const savedAppend = scenario === "saved-early-append";
    const parkedDirect = scenario.startsWith("parked-");
    const cancelReturn = scenario === "parked-cancel-return";
    const cancelPreedit = scenario === "parked-cancel-preedit";
    const restoreFirst = scenario === "parked-identical-before-focus";
    const moved = scenario === "parked-selection-move";
    const identical = scenario === "parked-identical-selection" || restoreFirst || moved;
    const alreadyFocused = scenario === "parked-focused-input-only";
    const tabDraft =
      savedSuffix || inputOnly || savedAppend || retainedPending
        ? "abcd"
        : unrelatedEmoji
          ? "😀"
          : undefined;
    const storedText =
      retainedUnrelated || unrelatedEmoji ? "note" : tabDraft === "abcd" ? "abcd!" : "saved: ";
    if (tabDraft) {
      const target = storageTargetForGateway(
        context.theme.settings.gatewayUrl,
        "test-recovery-scope",
      );
      writeStoredOutboxStore(sessionStorage, target, {
        version: 4,
        gatewayOwner: target.gatewayOwner,
        recovery: {},
        sessions: { [tabKey]: { updatedAt: Date.now(), draftRevision: 6, draft: tabDraft } },
      });
    }
    const read = vi
      .spyOn(draftStore, "readDurableComposerDraft")
      .mockImplementation((target) =>
        target.scopeKey === scopeKey
          ? pending.promise
          : Promise.resolve<ReadResult>({ status: "not-found", revision: 0 }),
      );
    const write = vi
      .spyOn(draftStore, "writeDurableComposerDraft")
      .mockResolvedValue({ status: "persisted" });
    const host = document.body.appendChild(createApplicationContextProvider(context));
    const link = host.appendChild(document.createElement("a"));
    const href = location.href;
    const previousState: unknown = history.state;
    let published = href;
    let layout = singlePaneLayout("column", "pane", "agent:main:origin");
    let pageContext: ApplicationContext | undefined = context;
    const retention = new ChatPageRetainedSessions(host, {
      context: () => pageContext,
      presented: () => true,
      routeHref: () => published,
      layout: () => layout,
      narrow: () => false,
      selectReplacement: vi.fn(),
      adoptNavigation: vi.fn(),
    });
    retention.connect();
    onTestFinished(() => {
      historyGate.resolve();
      pending.resolve({ status: "not-found", revision: 0 });
      retention.disconnect();
      host.remove();
      history.replaceState(previousState, "", href);
      vi.restoreAllMocks();
    });
    function navigate(key: string) {
      link.href = `#${key}`;
      link.focus();
      runSessionNavigationIntent(link, {
        face: "chat",
        sessionKey: key,
        commit: () => {
          history.replaceState(null, "", link.href);
          return true;
        },
      });
    }
    function publish(key: string) {
      published = location.href;
      layout = singlePaneLayout("column", "pane", key);
      retention.retain([{ id: "pane", sessionKey: key }]);
      retention.settleRoute({ sessionKey: key });
    }
    // A pane opened by the router has no earlier sidebar draft to park.
    if (!retainedPending && !retainedEmpty) {
      navigate(sessionKey);
    }
    // jsdom has no keyboard default action. Apply it to the actual focus owner.
    const type = (text: string) => {
      for (const key of text) {
        const target = expectDefined(document.activeElement, "keyboard target");
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        if (!target.dispatchEvent(event)) {
          continue;
        }
        const input = document.activeElement;
        if (!(input instanceof HTMLTextAreaElement)) {
          throw new Error("No focused native composer");
        }
        const init = { data: key, inputType: "insertText", bubbles: true };
        if (input.dispatchEvent(new InputEvent("beforeinput", { ...init, cancelable: true }))) {
          input.setRangeText(key, input.selectionStart, input.selectionEnd, "end");
          input.dispatchEvent(new InputEvent("input", init));
        }
      }
    };
    if (scenario === "retained-before-mount") {
      // The layout retained B, but no pane or editor was mounted before leaving.
      publish(sessionKey);
      navigate("agent:main:c");
      publish("agent:main:c");
      navigate(sessionKey);
    }
    if (scenario.startsWith("first-")) {
      const key = scenario.slice("first-".length);
      const start = new KeyboardEvent("keydown", {
        key,
        keyCode: 229,
        isComposing: key === "Unidentified",
        bubbles: true,
        cancelable: true,
      });
      expect(link.dispatchEvent(start)).toBe(true);
      const field = expectDefined(host.querySelector(":scope > textarea"), "first IME target");
      expect(document.activeElement).toBe(field);
      if (!(field instanceof HTMLTextAreaElement)) {
        throw new Error("Expected native IME target");
      }
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      field.value = "語";
      field.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }));
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    } else if (prefixSelection) {
      type("abc");
      const field = document.activeElement;
      if (!(field instanceof HTMLTextAreaElement) || field.parentElement !== host) {
        throw new Error("Expected temporary sidebar editor");
      }
      field.setSelectionRange(1, 2);
    } else if (savedAppend) {
      type("X");
    } else if (scenario !== "suspend-before-edit" && !tabDraft && !parkedDirect && !retainedEmpty) {
      type("ab");
    }
    if (scenario === "before-mount" || scenario === "cancel-return" || prefixSelection) {
      navigate("agent:main:c");
      publish("agent:main:c");
      const previous = location.href;
      navigate(sessionKey);
      if (prefixSelection) {
        type("X");
      }
      if (scenario === "cancel-return") {
        type("discard");
        history.replaceState(null, "", previous);
        window.dispatchEvent(new PopStateEvent("popstate"));
        publish("agent:main:c");
        navigate(sessionKey);
      }
    }
    publish(sessionKey);
    const pane = Object.assign(document.createElement("openclaw-chat-pane"), {
      paneId: "pane",
      sessionKey,
      active: true,
      presented: true,
    });
    host.append(pane);
    const [scope] = await waitForSolid(() =>
      expectDefined(
        read.mock.calls.find(([target]) => target.scopeKey === scopeKey),
        "draft read",
      ),
    );
    expect(scope.recoveryScope).toBe("test-recovery-scope");
    const input = await waitForSolid(() => expectDefined(pane.composerElement, "composer"));
    await waitForSolid(() => expect(held).toHaveBeenCalled());
    const dock = scenario.startsWith("dock-")
      ? host.appendChild(document.createElement("input"))
      : undefined;
    if (dock) {
      chatInputOwnerForContext(context).claim("dock");
      onTestFinished(() => chatInputOwnerForContext(context).claim("page"));
      dock.focus();
      if (scenario === "dock-key-during-restore") {
        dock.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true }));
      }
      expect(document.activeElement).toBe(dock);
    }
    if (scenario === "disconnect") {
      retention.disconnect();
      expect(host.querySelectorAll(":scope > textarea")).toHaveLength(0);
    }
    if (scenario === "scope-loss") {
      const composer = getChatComposerState(pane.presentationId ?? "single");
      expect(composer.sidebarInput).toBeDefined();
      pageContext = undefined;
      publish(sessionKey);
      expect(composer.sidebarInput).toBeUndefined();
      expect(host.querySelectorAll(":scope > textarea")).toHaveLength(0);
    }
    if (scenario === "suspend-before-edit") {
      const composer = getChatComposerState(pane.presentationId ?? "single");
      expect(composer.sidebarInput).toBeDefined();
      history.replaceState(null, "", "#settings");
      retention.suspend();
      expect(composer.sidebarInput).toBeUndefined();
      history.replaceState(null, "", link.href);
      publish(sessionKey);
      expect(composer.sidebarInput).toBeDefined();
      input.focus();
      type("ab");
    }
    if (parkedDirect) {
      input.focus();
      type("ab");
      expect(input.value).toBe("ab");
      const selected = identical || cancelPreedit || cancelReturn;
      if (selected) {
        input.setSelectionRange(0, 2);
      }
      navigate("agent:main:c");
      pane.presented = false;
      publish("agent:main:c");
      const previous = location.href;
      navigate(sessionKey);
      if (cancelReturn) {
        pane.presented = true;
        publish(sessionKey);
        input.focus();
        type("discard");
        expect(input.value).toBe("discard");
        history.replaceState(null, "", previous);
        window.dispatchEvent(new PopStateEvent("popstate"));
        pane.presented = false;
        publish("agent:main:c");
        navigate(sessionKey);
      } else if (cancelPreedit) {
        // No default action: isolate preedit cancellation from IME-first routing.
        link.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
        const field = document.activeElement;
        if (!(field instanceof HTMLTextAreaElement) || field === input) {
          throw new Error("Expected temporary capture");
        }
        field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        field.value = "preedit";
        field.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
        field.blur();
      } else {
        type(identical ? "ab" : "cd");
      }
      pane.presented = true;
      if (alreadyFocused) {
        input.focus();
        expect(document.activeElement).toBe(input);
      }
      publish(sessionKey);
      if (restoreFirst) {
        expect(document.activeElement).toBe(host.querySelector(":scope > textarea"));
      } else {
        if (!alreadyFocused) {
          input.focus();
        }
        if (cancelPreedit || cancelReturn) {
          expect(input.value).toBe("ab");
          expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2]);
          input.setSelectionRange(2, 2);
        }
        const caret = selected ? 2 : 4;
        expect([input.selectionStart, input.selectionEnd]).toEqual([caret, caret]);
        if (alreadyFocused) {
          input.setRangeText("ef", input.selectionStart, input.selectionEnd, "end");
          input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "ef" }));
        } else {
          type("ef");
        }
        expect(input.value).toBe(selected ? "abef" : "abcdef");
        if (moved) {
          input.setSelectionRange(1, 2);
        }
      }
    }
    if (scenario === "reentry") {
      navigate("agent:main:c");
      pane.presented = false;
      publish("agent:main:c");
      for (const key of ["agent:main:d", "agent:main:e", "agent:main:f"]) {
        navigate(key);
        publish(key);
      }
      navigate(sessionKey);
      type("cd");
      pane.presented = true;
      publish(sessionKey);
    }
    if (scenario === "suspend") {
      input.focus();
      type("cd");
      const composer = getChatComposerState(pane.presentationId ?? "single");
      expect(composer.composerTextarea).toBe(input);
      const sendDraft = expectDefined(composer.sendDraft, "mounted composer send");
      const enter = (options: KeyboardEventInit) =>
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            ...options,
          }),
        );
      expect(enter({ shiftKey: true })).toBe(true);
      expect(enter({ isComposing: true })).toBe(true);
      expect(enter({ ctrlKey: true })).toBe(false);
      expect(composer.presentation.queuedSubmit).toBeNull();
      expect(sendDraft()).toBe(false);
      input.blur();
      history.replaceState(null, "", "#settings");
      retention.suspend();
      expect(composer.sidebarInput).toBeUndefined();
      expect(host.querySelectorAll(":scope > textarea")).toHaveLength(0);
      history.replaceState(null, "", link.href);
      publish(sessionKey);
    }
    if (scenario === "direct" || scenario === "selection") {
      input.focus();
      expect(input.value).toBe("ab");
      type("cd");
      expect(input.value).toBe("abcd");
      if (scenario === "selection") {
        input.setSelectionRange(2, 3);
        type("x");
      }
    }
    if (tabDraft) {
      await waitForSolid(() => expect(input.value).toBe(tabDraft));
    }
    if (retainedPending || retainedEmpty) {
      navigate("agent:main:c");
      pane.presented = false;
      publish("agent:main:c");
      if (retainedEmpty) {
        expect(input.value).toBe("");
      } else {
        input.setSelectionRange(1, 2);
      }
      navigate(sessionKey);
      type(retainedEmpty ? "ab" : retainedIdentical ? "b" : "X");
      expect(document.activeElement).toBe(host.querySelector(":scope > textarea"));
      await vi.waitFor(() => expect(location.href).toBe(link.href));
      publish(sessionKey);
      expect(pane.composerElement).toBe(input);
      if (retainedEmpty && !erasePrefix) {
        input.focus();
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe("ab");
        type("c");
        expect(input.value).toBe("abc");
      }
      expect(send).not.toHaveBeenCalled();
    }
    if (erasePrefix) {
      input.focus();
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("ab");
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
      input.select();
      const deletion = { bubbles: true, inputType: "deleteContentBackward" };
      const before = new InputEvent("beforeinput", { ...deletion, cancelable: true });
      expect(input.dispatchEvent(before)).toBe(true);
      input.setRangeText("", input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(new InputEvent("input", deletion));
      expect(input.value).toBe("");
      type("cd");
      expect(input.value).toBe("cd");
      expect(send).not.toHaveBeenCalled();
    }
    if (savedAppend) {
      input.focus();
      expect(input.value).toBe("abcdX");
      expect([input.selectionStart, input.selectionEnd]).toEqual([5, 5]);
      type("Y");
      expect(input.value).toBe("abcdXY");
    }
    if (inputOnly) {
      input.focus();
      input.setRangeText("X", 4, 4, "end");
      input.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: "X" }),
      );
      expect(input.value).toBe("abcdX");
    }
    if (unrelatedEmoji) {
      input.focus();
      input.select();
      type("😁");
      expect(input.value).toBe("😁");
    }
    if (savedSuffix) {
      input.focus();
      input.setSelectionRange(1, 2);
      type("X");
      expect(input.value).toBe("aXcd");
      input.blur();
      history.replaceState(null, "", "#settings");
      retention.suspend();
      history.replaceState(null, "", link.href);
      publish(sessionKey);
      expect(input.value).toBe("aXcd");
      input.focus();
      input.setSelectionRange(3, 4);
      type("Y");
      expect(input.value).toBe("aXcY");
      input.setSelectionRange(2, 2);
    }
    const composing = scenario.startsWith("ime-");
    const commits = scenario.startsWith("ime-commit");
    const early = scenario.endsWith("-before-restore");
    function finishComposition() {
      if (commits) {
        input.value = "abcd語";
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }));
      } else {
        input.blur();
      }
      flush();
    }
    if (composing) {
      input.focus();
      type("cd");
      expect(input.value).toBe("abcd");
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.value = "abcdpreedit";
      input.dispatchEvent(
        new InputEvent("input", {
          inputType: "insertCompositionText",
          bubbles: true,
          isComposing: true,
        }),
      );
      flush();
      expect(input.value).toBe("abcdpreedit");
      if (early) {
        finishComposition();
        expect(input.value).toBe(commits ? "abcd語" : "abcd");
        input.focus();
        type("x");
        flush();
        expect(input.value).toBe(commits ? "abcd語x" : "abcdx");
      }
    }
    const mimeType = "text/plain";
    pending.resolve({
      status: "found",
      draft: {
        text: savedAppend ? "abcd" : storedText,
        revision: 7,
        writeId: "stored",
        attachments: [
          { blob: new Blob(["proof"], { type: mimeType }), mimeType, fileName: "proof.txt" },
        ],
      },
    });
    const destinationWrites = () =>
      write.mock.calls.filter(([target]) => target.scopeKey === scopeKey);
    await pane.composerRestoring;
    if (restoreFirst || scenario === "retained-empty-direct" || moved) {
      const restored = moved ? "saved: abef" : restoreFirst ? "saved: ab" : "saved: abc";
      const range = moved ? [8, 9] : [restored.length, restored.length];
      await waitForSolid(() => {
        expect(input.value).toBe(restored);
        expect(document.activeElement).toBe(input);
        expect([input.selectionStart, input.selectionEnd]).toEqual(range);
      });
      expect(send).not.toHaveBeenCalled();
      type(moved ? "X" : restoreFirst ? "ef" : "d");
    }
    if (retainedIdentical) {
      await waitForSolid(() => {
        expect(input.value).toBe(storedText);
        expect(host.querySelectorAll(":scope > textarea")).toHaveLength(0);
        if (!retainedUnrelated) {
          expect(document.activeElement).toBe(input);
          expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
        }
      });
      // Let an unintended persistNow reach the durable store before typing.
      await pane.updateComplete;
      await Promise.resolve();
      expect(destinationWrites()).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
      if (retainedUnrelated) {
        expect(input.value).toBe("note");
        expect(document.activeElement).not.toBe(input);
        expect([input.selectionStart, input.selectionEnd]).not.toEqual([2, 2]);
        return;
      }
      type("X");
      expect(input.value).toBe("abXcd!");
    }
    if (composing && !early) {
      flush();
      const composer = getChatComposerState(pane.presentationId ?? "single");
      expect(composer.sidebarInput).toBeDefined();
      expect(input.value).toBe("abcdpreedit");
      expect(write.mock.calls.some(([, draft]) => draft.text.includes("preedit"))).toBe(false);
      finishComposition();
    }
    const suffix = composing || ["direct", "reentry", "suspend"].includes(scenario) ? "cd" : "";
    const committed = `${commits ? "語" : ""}${early ? "x" : ""}`;
    const captions: Record<string, string> = {
      "unrelated-emoji": "note😁",
      "saved-suffix": "aXcY!",
      "input-only": "abcdX!",
      "saved-early-append": "abcdXY",
      "cold-empty-delete": "saved: cd",
      "retained-empty-delete": "saved: cd",
      "retained-empty-direct": "saved: abcd",
      "parked-identical-before-focus": "saved: abef",
      "parked-selection-move": "saved: aXef",
      "retained-pending-selection": "aXcd!",
      "retained-pending-identical": "abXcd!",
      "prefix-selection": "saved: aXc",
      "parked-direct-return": "saved: abcdef",
      "first-Process": "saved: 語",
      "first-Unidentified": "saved: 語",
      "parked-cancel-preedit": "saved: abef",
      "parked-cancel-return": "saved: abef",
      "parked-identical-selection": "saved: abef",
      "parked-focused-input-only": "saved: abcdef",
      selection: "saved: abxd",
    };
    const expected = captions[scenario] ?? `saved: ab${suffix}${committed}`;
    if (scenario === "disconnect" || scenario === "scope-loss") {
      await waitForSolid(() => expect(input.value).toBe("saved: "));
      expect(send).not.toHaveBeenCalled();
      return;
    }
    // Assert against the visible destination, not a draft found only on return.
    await waitForSolid(() => expect(pane.composerElement?.value).toBe(expected));
    if (dock) {
      expect(document.activeElement).toBe(dock);
    }
    const beforeSuffix = inputOnly || scenario === "selection" || prefixSelection;
    if (retainedIdentical) {
      expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
    } else if (moved) {
      expect([input.selectionStart, input.selectionEnd]).toEqual([9, 9]);
    } else if (
      erasePrefix ||
      retainedEmpty ||
      tabDraft ||
      early ||
      parkedDirect ||
      scenario === "direct" ||
      beforeSuffix
    ) {
      const caret =
        savedSuffix || retainedPending ? 2 : beforeSuffix ? expected.length - 1 : expected.length;
      await waitForSolid(() => {
        expect([input.selectionStart, input.selectionEnd]).toEqual([caret, caret]);
      });
    }
    expect(host.querySelectorAll(":scope > textarea")).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    // The caption may already be saved when eviction consults the tab revision.
    // Inspect the final scoped payload, not just the first matching caption.
    const routeSwitch = vi.spyOn(ChatComposerPersistence.prototype, "persistForRouteSwitchResult");
    const beforeSwitch = destinationWrites().length;
    pane.prepareForEviction();
    // Durable writes await the already-loaded store before reaching the spy.
    await Promise.resolve();
    const result = routeSwitch.mock.results.at(-1);
    const diagnostic = () =>
      JSON.stringify({
        beforeSwitch,
        decoder: typeof Uint8Array.fromBase64,
        status: result?.type === "return" ? result.value.status : result?.type,
        writes: write.mock.calls.map(([target, draft]) => ({
          key: target.scopeKey,
          revision: draft.revision,
          text: draft.text,
          bytes: draft.attachments.map(({ blob }) => blob.size),
        })),
      });
    expect(routeSwitch, diagnostic()).toHaveBeenCalled();
    const [target, saved] = await vi.waitFor(() =>
      expectDefined(destinationWrites().at(-1), diagnostic()),
    );
    expect(target, diagnostic()).toEqual(scope);
    for (const [, payload] of destinationWrites()) {
      expect(payload.text, diagnostic()).not.toBe("");
      expect(payload.text, diagnostic()).not.toContain("preedit");
      expect(payload.attachments, diagnostic()).toHaveLength(1);
    }
    expect(saved.text, diagnostic()).toBe(expected);
    expect(send).not.toHaveBeenCalled();
    expect(saved.attachments, diagnostic()).toHaveLength(1);
    const file = expectDefined(saved.attachments[0], "restored attachment");
    expect(file.fileName).toBe("proof.txt");
    expect(await readBlobAsDataUrl(file.blob)).toBe("data:text/plain;base64,cHJvb2Y=");
  },
);

it("merges sidebar typing into the parked draft but never a replacement session", async () => {
  const { render } = mountedFixture("parked-sidebar");
  const { pane } = render({ draft: "saved: " });
  await pane.updateComplete;
  await pane.composerRestoring;
  const insert = expectDefined(pane.captureDraftInsertion(), "scoped draft owner");
  pane.presented = false;
  await Promise.resolve();
  flush();
  expect(insert("bravo")).toBe(7);
  pane.presented = true;
  await waitForSolid(() => expect(pane.composerElement?.value).toBe("saved: bravo"));
  pane.sessionKey = "agent:main:replacement";
  await pane.updateComplete;
  expect(insert("wrong session")).toBeUndefined();
  expect(pane.composerElement?.value ?? "").not.toContain("wrong session");
});

it.each([false, true])(
  "holds DOM completion until the yielded pane mounts or retires (retire: %s)",
  async (retire) => {
    const bootComposer = document.createElement("textarea");
    bootComposer.id = "openclaw-boot-composer";
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    document.body.append(bootComposer);
    adoptBootComposer(true);
    const yielding = createDeferred();
    vi.stubGlobal("chrome", {});
    vi.stubGlobal("scheduler", { yield: () => yielding.promise });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    onTestFinished(() => {
      retireBootComposer();
      document.documentElement.removeAttribute("data-openclaw-boot-chat");
      document.documentElement.removeAttribute("data-openclaw-warm-frame");
      yielding.resolve();
      hidden.mockRestore();
      vi.unstubAllGlobals();
    });
    const { pane, container } = mountedFixture("yielded-pane").render({
      active: true,
      presented: true,
    });
    await vi.dynamicImportSettled();
    flush();
    let completed = false;
    const completion = pane.updateComplete.then(() => {
      completed = true;
    });
    await Promise.resolve();
    flush();
    expect(pane.querySelector(".chat-pane__header")).toBeNull();
    expect(pane.querySelector(".lazy-view-state--route")).not.toBeNull();
    expect(completed).toBe(false);

    if (retire) {
      container.remove();
      await completion;
    }
    yielding.resolve();
    await completion;
    await Promise.resolve();
    flush();
    expect(completed).toBe(true);
    expect(pane.querySelectorAll(".chat-pane__header")).toHaveLength(retire ? 0 : 1);
  },
);

it("mounts route handoffs immediately without a retained boot composer", async () => {
  const yieldTask = vi.fn(() => Promise.resolve());
  vi.stubGlobal("chrome", {});
  vi.stubGlobal("scheduler", { yield: yieldTask });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { pane } = mountedFixture("immediate-pane").render({ active: true, presented: true });
  await waitForSolid(() => expect(pane.querySelector(".chat-pane__header")).not.toBeNull());
  await pane.updateComplete;
  expect(yieldTask).not.toHaveBeenCalled();
});

it("applies a route draft and its focus cue to an already mounted native pane", async () => {
  const { pane } = mountedFixture("bridge-draft").render({ active: true, presented: true });
  const textarea = await waitForSolid(() =>
    expectDefined(pane.querySelector<HTMLTextAreaElement>(composerSelector), "composer"),
  );
  Object.assign(pane, { draft: "What can you do?", focusComposer: true });
  await pane.updateComplete;
  expect(textarea.value).toBe("What can you do?");
  expect(document.activeElement).toBe(textarea);
  expect(textarea.closest(".agent-chat__input")?.classList).toContain(
    "agent-chat__input--prefill-attention",
  );
});

it("updates held Send as a mounted composer's draft changes between commands and ordinary input", async () => {
  const fixture = mountedFixture("held-send");
  const client = expectDefined(fixture.context.gateway.snapshot.client, "recovering client");
  Object.defineProperty(client, "recoveryScopeReady", { value: false });
  const container = document.body.appendChild(createApplicationContextProvider(fixture.context));
  onTestFinished(() => container.remove());
  const pane = fixture.mount(fixture.sessionKey);
  container.appendChild(pane.element);
  await pane.updateComplete;
  const sendChat = vi.spyOn(pane.state, "handleSendChat").mockResolvedValue(undefined);
  pane.state.handleChatDraftChange("/stop");
  await pane.updateComplete;
  const input = expectDefined(
    pane.querySelector<HTMLTextAreaElement>(composerSelector),
    "composer",
  );
  const send = expectDefined(pane.querySelector<HTMLButtonElement>(".chat-send-btn--send"), "send");
  const edit = async (draft: string) => {
    input.value = draft;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await pane.updateComplete;
    expect(pane.querySelector(composerSelector)).toBe(input);
  };

  expect(send.disabled).toBe(false);
  await edit("Keep this ordinary draft");
  expect(input.value).toBe("Keep this ordinary draft");
  expect(send.disabled).toBe(true);
  send.click();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(sendChat).not.toHaveBeenCalled();

  await edit("/approve approval-123 allow-once");
  expect(send.disabled).toBe(false);
  send.click();
  expect(sendChat).toHaveBeenCalledOnce();
});

it("replaces the command provider while document-hidden rendering is parked", async () => {
  let visibility: DocumentVisibilityState = "visible";
  const visibilitySpy = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibility);
  onTestFinished(() => visibilitySpy.mockRestore());
  const { sessionKey, render } = mountedFixture("bridge-board-provider");
  const first = createMockBoardProvider(sessionKey);
  const second = createMockBoardProvider(sessionKey);
  const subscribe = vi.spyOn(second.events, "subscribe");
  const { pane } = render({ boardProvider: first });
  await pane.updateComplete;
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  pane.boardProvider = second;
  await waitForSolid(() => expect(subscribe).toHaveBeenCalledOnce());
  second.emitCommand({ kind: "focus_tab", tabId: "research" });
  expect(loadSettings().boardSessionViews?.[sessionKey]?.activeTabId).toBe("research");
  first.emitCommand({ kind: "focus_tab", tabId: "main" });
  expect(loadSettings().boardSessionViews?.[sessionKey]?.activeTabId).toBe("research");
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await pane.updateComplete;
});

it("opens provider findings through the mounted pane's first rendered frame", async () => {
  const review = {
    id: "bridge-review",
    runId: "bridge-paused-run",
    canContinue: true,
    explanation: "The agent tried to modify a synthetic file outside the selected project.",
    continuationMessage: "Continue only inside the selected project.",
  };
  const { container, pane } = mountedFixture("bridge-provider-review", {
    agentId: "main",
    providerReview: review,
  }).render({ active: true });
  const dialog = () => container.querySelector("openclaw-modal-dialog");
  await pane.updateComplete;
  await vi.dynamicImportSettled();
  const reviewButton = await waitForSolid(() =>
    expectDefined(
      container.querySelector<HTMLButtonElement>(".chat-provider-review button"),
      "provider review",
    ),
  );
  reviewButton.click();
  await vi.dynamicImportSettled();
  await waitForSolid(() => {
    expect(dialog()?.textContent).toContain(review.explanation);
    expect(dialog()?.querySelector("blockquote")?.textContent).toBe(review.continuationMessage);
  });
  expectDefined(
    container.querySelector<HTMLButtonElement>("openclaw-modal-actions button"),
    "modal action",
  ).click();
  await waitForSolid(() => expect(dialog()).toBeNull());
  expect(reviewButton.isConnected).toBe(true);
  reviewButton.click();
  await waitForSolid(() => expect(dialog()?.textContent).toContain(review.explanation));
});

it.each([
  "ready",
  "holding",
  "fallback",
  "unavailable",
  "unavailable-holding",
  "unavailable-fallback",
] as const)(
  "admits the first pane from a pending snapshot, bounded at 100ms (%s)",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const yielding = createDeferred();
    const yieldTask = vi.fn(() => yielding.promise);
    vi.stubGlobal("scheduler", { yield: yieldTask });
    onTestFinished(() => {
      yielding.resolve();
      vi.unstubAllGlobals();
    });
    const bootComposer = document.createElement("textarea");
    bootComposer.id = "openclaw-boot-composer";
    bootComposer.value = "Keep the pending draft";
    bootComposer.setAttribute("data-focused", "");
    document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    document.body.append(bootComposer);
    bootComposer.focus();
    bootComposer.setSelectionRange(5, 8, "backward");
    adoptBootComposer(true);
    onTestFinished(() => {
      retireBootComposer();
      document.documentElement.removeAttribute("data-openclaw-boot-chat");
      document.documentElement.removeAttribute("data-openclaw-warm-frame");
    });
    const fixture = mountedFixture("snapshot-admission");
    const gateway = fixture.context.gateway;
    gateway.snapshot.phase = "connecting";
    Object.defineProperty(gateway.snapshot.client, "offlineRecoveryScope", { value: "account-a" });
    const key = resolveChatSnapshotKey(
      {
        settings: gateway.connection,
        client: gateway.snapshot.client,
        hello: gateway.snapshot.hello,
        agentsList: fixture.context.agents.state.agentsList,
      },
      { sessionKey: fixture.sessionKey },
    );
    const read = createDeferred<unknown>();
    const disk = vi
      .spyOn(snapshotDatabase, "readStoredChatSnapshotRecord")
      .mockReturnValue(read.promise);
    onTestFinished(async () => {
      read.resolve(undefined);
      discardPrewarmedChatSnapshot();
      disk.mockRestore();
      vi.useRealTimers();
    });
    const prepared = prewarmChatSnapshot(key);
    const warmFrame = outcome.endsWith("holding")
      ? "holding"
      : outcome.endsWith("fallback")
        ? "fallback"
        : undefined;
    if (warmFrame) {
      document.documentElement.setAttribute("data-openclaw-warm-frame", warmFrame);
    }
    const view = fixture.render({
      active: true,
      ownsRouteComposer: true,
      presentationId: "snapshot-active",
      sessionSnapshotStore: new SessionSnapshotStore(),
    });
    const inactive = fixture.render({
      paneId: "inactive",
      active: false,
      ownsRouteComposer: false,
      presentationId: "snapshot-inactive",
      sessionSnapshotStore: new SessionSnapshotStore(),
    });
    flush();
    await vi.advanceTimersByTimeAsync(99);
    flush();
    expect(view.pane.querySelector(".chat-pane__header")).toBeNull();
    expect(view.pane.querySelector(".lazy-view-state--route")).not.toBeNull();
    expect(inactive.pane.querySelector("textarea")).toBeNull();
    expect(view.pane.querySelectorAll("textarea")).toHaveLength(1);
    expect(view.pane.querySelector("textarea")).toBe(bootComposer);
    expect(bootComposer.value).toBe("Keep the pending draft");
    inactive.container.remove();
    if (!outcome.startsWith("unavailable")) {
      read.resolve({
        projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
        savedAt: 1,
        sessionKey: key,
        sessionId: "snapshot-session",
        snapshot: {
          messages: [{ role: "assistant", content: "Stored conversation" }],
          pagination: { hasMore: false, completeSnapshot: true },
          sessionId: "snapshot-session",
          sessionState: {
            archived: true,
            unarchiveAllowed: false,
            parentSession: { key: "agent:main:parent", title: "Stored parent" },
          },
        },
      });
      await prepared;
      await vi.advanceTimersByTimeAsync(0);
      flush();
      expect(view.pane.querySelector(".chat-pane__header")).not.toBeNull();
      expect(view.pane.querySelector(".lazy-view-state--route")).toBeNull();
      expect(view.pane.querySelector(".chat-pane__parent-session")?.textContent).toContain(
        "Stored parent",
      );
      await waitForSolid(() =>
        expect(view.pane.querySelector(".agent-chat__disabled-banner--replacement")).not.toBeNull(),
      );
      expect(view.pane.querySelector(".agent-chat__input")).toBeNull();
      expect(view.pane.querySelector('[data-cached-session="true"]')).not.toBeNull();
      if (outcome === "holding") {
        // The existing held-warm split is inside the mounted pane, not before it.
        expect(yieldTask).toHaveBeenCalledOnce();
        expect(view.pane.textContent).not.toContain("Stored conversation");
        expect(view.pane.querySelector(".chat-conversation-loading")).toBeNull();
        yielding.resolve();
        await yielding.promise;
        flush();
      } else {
        expect(yieldTask).not.toHaveBeenCalled();
      }
      expect(view.pane.textContent).toContain("Stored conversation");
    } else {
      await vi.advanceTimersByTimeAsync(1);
      flush();
      if (warmFrame) {
        expect(yieldTask).not.toHaveBeenCalled();
      } else {
        expect(view.pane.querySelector(".chat-pane__header")).toBeNull();
        expect(view.pane.querySelector("textarea")).toBe(bootComposer);
        expect(yieldTask).toHaveBeenCalledOnce();
        yielding.resolve();
        await yielding.promise;
        flush();
      }
      expect(view.pane.querySelector(".chat-pane__header")).not.toBeNull();
      expect(view.pane.querySelector(".lazy-view-state--route")).toBeNull();
      const composer = view.pane.querySelector<HTMLTextAreaElement>(composerSelector);
      expect(composer?.value).toBe("Keep the pending draft");
      await view.pane.updateComplete;
      expect([
        composer?.selectionStart,
        composer?.selectionEnd,
        composer?.selectionDirection,
      ]).toEqual([5, 8, "backward"]);
      expect(view.pane.querySelectorAll("textarea")).toHaveLength(1);
      read.resolve(undefined);
      await prepared;
    }
  },
);
