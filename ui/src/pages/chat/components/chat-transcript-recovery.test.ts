/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { resetChatViewState } from "../chat-view-state.test-support.ts";
import {
  cacheChatSessionSnapshot,
  createChatDisplayFacts,
  readChatSessionSnapshot,
  resolveChatSnapshotKey,
  type ChatMessageCache,
} from "../session-message-cache.ts";
import { createSnapshotRecord } from "../session-snapshot-projection.ts";
import { parseSnapshotRecord } from "../session-snapshot-record.ts";
import { renderChatThread, TranscriptTestHost } from "../test-helpers/chat-transcript-native.tsx";
import type { SidebarFullMessageLoader } from "./chat-sidebar-content-types.ts";
import { toggleTranscriptSearch, type ChatThreadProps } from "./chat-thread-interactions.ts";
import { createChatTranscript } from "./chat-transcript-controller.ts";
import { projectTranscriptRecovery } from "./chat-transcript-recovery.ts";
import {
  flushDeferredRowPrune,
  threadProps,
  useTranscriptDom,
} from "./chat-transcript.test-support.ts";

type FullMessageResult = Awaited<ReturnType<SidebarFullMessageLoader>>;

const previewMessage = {
  role: "assistant",
  content: "Preview\n...(truncated)...",
  __openclaw: { id: "assistant-full-1", truncated: true },
  timestamp: 1_000,
};

function fullMessage(content: string): FullMessageResult {
  return { ok: true, message: { role: "assistant", content } };
}
const resolvedLoader = (body: string) =>
  vi.fn<SidebarFullMessageLoader>().mockResolvedValue(fullMessage(body));
const bubble = (pane: RecoveryTranscriptElement) => pane.querySelector(".chat-bubble");
const shows = (pane: RecoveryTranscriptElement, text: string, timeout = 1_000) =>
  vi.waitFor(() => expect(pane.textContent).toContain(text), { timeout });
async function render(pane: RecoveryTranscriptElement, patch: Partial<ChatThreadProps> = {}) {
  Object.assign(pane.props, patch);
  pane.requestRender();
  await pane.updateComplete;
}

class RecoveryTranscriptElement extends TranscriptTestHost {
  props: ChatThreadProps = threadProps("recovery-pane");
  resetPresentationOnDisconnect = true;
  override readonly transcript = createChatTranscript(() => this.props.paneId);

  override renderTranscript = () => renderChatThread(this.props, this.transcript, { search: true });

  override disconnectedCallback() {
    if (this.resetPresentationOnDisconnect) {
      resetChatViewState(this.props.paneId);
    }
    super.disconnectedCallback();
  }
}

customElements.define("test-recovery-transcript", RecoveryTranscriptElement);

function mountTranscript(
  paneId: string,
  loadFullAssistantMessage: SidebarFullMessageLoader,
  sessionKey = "agent:work:main",
): RecoveryTranscriptElement {
  const pane = document.createElement("test-recovery-transcript") as RecoveryTranscriptElement;
  pane.props = {
    ...threadProps(paneId, sessionKey, [previewMessage]),
    fullMessageAgentId: "work",
    loadFullAssistantMessage,
  };
  document.body.append(pane);
  return pane;
}

async function searchTranscript(pane: RecoveryTranscriptElement, query: string) {
  if (!pane.querySelector(".agent-chat__search-bar input")) {
    toggleTranscriptSearch(pane.props.paneId);
    await pane.settleUpdates();
  }
  const input = await waitForSolid(() =>
    expectDefined(
      pane.querySelector<HTMLInputElement>(".agent-chat__search-bar input"),
      "transcript search input",
    ),
  );
  input.value = query;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await pane.settleUpdates();
}

describe("chat transcript full-message recovery", () => {
  useTranscriptDom();

  it("retains accepted long Markdown for reload without pairing or server replay data", async () => {
    const markdown = Array.from(
      { length: 24 },
      (_, i) => `- **Verification ${i + 1}** ${"Synthetic evidence. ".repeat(30)}`,
    ).join("\n\n");
    const source = { ...previewMessage, content: `${markdown.slice(0, 8000)}\n...(truncated)...` };
    const cache: ChatMessageCache = new Map();
    const host = {
      assistantAgentId: "work",
      settings: { gatewayUrl: "wss://cache.example" },
      client: { recoveryScope: "operator-a", recoveryScopeReady: true },
    };
    const target = { sessionKey: "agent:work:main", agentId: "work" };
    cacheChatSessionSnapshot(cache, host, target, {
      messages: [source],
      pagination: { hasMore: false },
      sessionId: "physical-session",
    });
    const pending = createDeferred<FullMessageResult>();
    const recovery = projectTranscriptRecovery(
      new Map(),
      threadProps("recovery-snapshot", target.sessionKey, [source], {
        fullMessageAgentId: target.agentId,
        displayFacts: createChatDisplayFacts(cache, host, target),
        loadFullAssistantMessage: () => pending.promise,
      }),
    );
    recovery.expand("assistant-full-1");
    pending.resolve({
      ok: true,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: markdown },
          { type: "openclaw_pairing_qr", terminalText: "Synthetic QR" },
        ],
        openclawResponsesInputReplay: { text: "Server replay only" },
      },
    });
    await pending.promise;
    expect(recovery.get("assistant-full-1")).toMatchObject({ status: "loaded", markdown });
    const snapshot = readChatSessionSnapshot(cache, host, target)!;
    const recovered = {
      source: source.content,
      message: { role: "assistant", content: [{ type: "text", text: markdown }] },
    };
    expect(snapshot.rowDisplay?.["assistant-full-1"]?.recoveredMessage).toEqual(recovered);
    const prepared = await createSnapshotRecord(resolveChatSnapshotKey(host, target), {
      savedAt: 1,
      snapshot,
    });
    const restored = await parseSnapshotRecord(prepared?.record);
    expect(restored?.snapshot.rowDisplay?.["assistant-full-1"]?.recoveredMessage).toEqual(
      recovered,
    );
    cacheChatSessionSnapshot(
      cache,
      host,
      target,
      expectDefined(restored, "restored snapshot").snapshot,
    );
    const pane = document.createElement("test-recovery-transcript") as RecoveryTranscriptElement;
    pane.props = threadProps("cached-search", target.sessionKey, [source], {
      fullMessageAgentId: target.agentId,
      displayFacts: createChatDisplayFacts(cache, host, target),
    });
    document.body.append(pane);
    await shows(pane, "Verification 24");
    await searchTranscript(pane, "Verification 24");
    expect(pane.querySelector(".chat-group.assistant")?.textContent).toContain("Verification 24");
    const otherHost = { ...host, client: { ...host.client, recoveryScope: "operator-b" } };
    await render(pane, { displayFacts: createChatDisplayFacts(cache, otherHost, target) });
    expect(pane.querySelector(".chat-group.assistant")).toBeNull();
  });

  it("recovers an oversized reply from its preview on each mount without retaining it", async () => {
    const markdown = `${"🦞".repeat(20_000)} COMPLETE_REPLY`;
    const cache: ChatMessageCache = new Map();
    const host = { assistantAgentId: "work", settings: { gatewayUrl: "wss://cache.example" } };
    const target = { sessionKey: "agent:work:main", agentId: "work" };
    cacheChatSessionSnapshot(cache, host, target, {
      messages: [previewMessage],
      pagination: { hasMore: false },
      sessionId: "physical-session",
    });
    const displayFacts = createChatDisplayFacts(cache, host, target);
    for (let mount = 0; mount < 2; mount++) {
      const pending = createDeferred<FullMessageResult>();
      const pane = document.createElement("test-recovery-transcript") as RecoveryTranscriptElement;
      pane.props = threadProps("bounded-recovery", target.sessionKey, [previewMessage], {
        fullMessageAgentId: target.agentId,
        displayFacts,
        loadFullAssistantMessage: () => pending.promise,
      });
      let renderTime = performance.now();
      const renderClock = vi.spyOn(performance, "now").mockImplementation(() => (renderTime += 20));
      document.body.append(pane);
      await pane.settleUpdates();
      renderClock.mockRestore();
      await waitForSolid(() => expect(bubble(pane)?.textContent).toContain("Preview"));
      pending.resolve(fullMessage(markdown));
      await waitForSolid(() => expect(bubble(pane)?.textContent).toContain("COMPLETE_REPLY"));
      expect(
        displayFacts.forRow("assistant-full-1")?.read()?.facts?.recoveredMessage,
      ).toBeUndefined();
      expect(readChatSessionSnapshot(cache, host, target)?.messages).toEqual([previewMessage]);
      pane.remove();
    }
  });

  it("updates an unchanged search when a hidden reply finishes recovering", async () => {
    const pending = createDeferred<FullMessageResult>();
    const load = vi.fn<SidebarFullMessageLoader>().mockImplementation(() => pending.promise);
    const pane = mountTranscript("recovery-active-search", load);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await searchTranscript(pane, "lunarneedle");
    expect(bubble(pane)).toBeNull();

    pending.resolve(fullMessage("The restored exhibit is lunarneedle."));
    await vi.waitFor(() => expect(bubble(pane)?.textContent).toContain("lunarneedle"));
    expect(load).toHaveBeenCalledOnce();
  });

  it("recovers an oversized source group with its tool cards and complete output", async () => {
    const output = "x".repeat(5_000_000) + " OUTPUT_END";
    const load = vi.fn<SidebarFullMessageLoader>().mockImplementation(async ({ maxChars }) => ({
      ok: true,
      message: {
        role: "assistant",
        __openclaw: { id: "oversized-tools" },
        content: [
          { type: "toolCall", id: "large-result", name: "exec", arguments: { command: "check" } },
          {
            type: "toolResult",
            id: "large-result",
            name: "exec",
            text: output.slice(0, maxChars ?? 500_000),
          },
        ],
      },
    }));
    const pane = mountTranscript("recovery-oversized-tools", load);
    pane.props = {
      ...pane.props,
      showToolCalls: true,
      messages: [
        {
          role: "assistant",
          content: "[chat.history omitted: message too large]",
          __openclaw: { id: "oversized-tools", truncated: true, reason: "oversized" },
        },
      ],
    };
    await waitForSolid(() =>
      expect(load).toHaveBeenCalledExactlyOnceWith({
        sessionKey: "agent:work:main",
        agentId: "work",
        messageId: "oversized-tools",
        maxChars: 8_000_000,
      }),
    );
    const disclosure = await waitForSolid(() =>
      expectDefined(
        pane.querySelector<HTMLButtonElement>(".chat-tool-msg-summary:enabled"),
        "recovered tool disclosure",
      ),
    );
    disclosure.click();
    await waitForSolid(() =>
      expect(pane.querySelector(".chat-tool-term__out")?.textContent).toBe(output),
    );
    expect(pane.textContent).not.toContain("This message is too large to display here.");
    expect(pane.textContent).not.toContain("Couldn’t load the full message. Try again.");
  });

  it("only withholds Copy while the full answer is loading", async () => {
    const pending = createDeferred<FullMessageResult>();
    const load = vi.fn<SidebarFullMessageLoader>().mockImplementation(() => pending.promise);
    const pane = mountTranscript("copy-recovery", load);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await shows(pane, "Preview");
    const button = () =>
      pane.querySelector<HTMLButtonElement>(".chat-group-footer-actions .chat-copy-btn");
    expect(button()).toBeNull();
    pending.resolve(fullMessage("Restored text."));
    await shows(pane, "Restored text.");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      expectDefined(button(), "restored Copy").click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("Restored text."));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a still-shortened successful read marked as a copyable preview", async () => {
    const load = vi.fn<SidebarFullMessageLoader>().mockResolvedValue({
      ok: true,
      message: {
        role: "assistant",
        content: "Larger preview",
        __openclaw: { id: "assistant-full-1", truncated: true, reason: "display-cap" },
      },
    });
    const pane = mountTranscript("still-shortened", load);
    await shows(pane, "Couldn’t load the full message. Try again.");
    expect(load).toHaveBeenCalledTimes(3);
    expect(pane.textContent).toContain("...(truncated)...");
    const copy = expectDefined(
      pane.querySelector<HTMLButtonElement>(".chat-group-footer-actions .chat-copy-btn"),
      "preview Copy",
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      copy.click();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(previewMessage.content));
    } finally {
      vi.unstubAllGlobals();
    }
    load.mockResolvedValue(fullMessage("Complete answer."));
    expectDefined(
      pane.querySelector<HTMLButtonElement>(".chat-message-load-error__retry"),
      "full-message retry",
    ).click();
    await shows(pane, "Complete answer.");
    expect(pane.textContent).not.toContain("...(truncated)...");
    expect(pane.textContent).not.toContain("Couldn’t load the full message. Try again.");
  });

  it("keeps the preview through bounded retries and recovers on manual retry", async () => {
    const load = vi.fn<SidebarFullMessageLoader>().mockRejectedValue(new Error("offline"));
    const pane = mountTranscript("recovery-unavailable", load);
    await shows(pane, "Couldn’t load the full message. Try again.");
    expect(load).toHaveBeenCalledTimes(3);
    expect(pane.textContent).toContain("Preview");
    expect(pane.textContent).toContain("...(truncated)...");
    expect(pane.querySelector(".chat-message-disclosure__toggle")).toBeNull();

    expect(pane.querySelector(".chat-group-footer-actions .chat-copy-btn")).not.toBeNull();
    load.mockResolvedValue(fullMessage("Available after retry."));
    expectDefined(
      pane.querySelector<HTMLButtonElement>(".chat-message-load-error__retry"),
      "full-message retry",
    ).click();
    await shows(pane, "Available after retry.");
    expect(pane.querySelector(".chat-group-footer-actions .chat-copy-btn")).not.toBeNull();
    expect(load).toHaveBeenCalledTimes(4);
  });

  it.each([
    { phase: "loading", retirement: "reconnect" },
    { phase: "loaded", retirement: "reconnect" },
    { phase: "loading", retirement: "remount" },
    { phase: "loading", retirement: "prune" },
  ])("retires $phase recovery on $retirement", async ({ phase, retirement }) => {
    const retired = createDeferred<FullMessageResult>();
    const current = createDeferred<FullMessageResult>();
    const load = vi
      .fn<SidebarFullMessageLoader>()
      .mockImplementationOnce(() => retired.promise)
      .mockImplementationOnce(() => current.promise);
    let pane = mountTranscript("recovery-reconnect", load);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    if (phase === "loaded") {
      retired.resolve(fullMessage("Retired body."));
      await shows(pane, "Retired body.");
    }

    const oldPane = pane;
    if (retirement === "prune") {
      await render(pane, { messages: [] });
      await render(pane, { messages: [previewMessage] });
    } else {
      pane.resetPresentationOnDisconnect = retirement === "remount";
      pane.remove();
      if (retirement === "reconnect") {
        document.body.append(pane);
      } else {
        pane = mountTranscript("recovery-reconnect", load);
      }
      await render(pane);
    }
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await flushDeferredRowPrune();
    expect(pane.textContent).not.toContain("Retired body.");

    if (retirement === "remount") {
      current.resolve(fullMessage("Current body."));
      await shows(pane, "Current body.");
    }

    if (phase === "loading") {
      const updates = vi.spyOn(oldPane, "requestRender");
      retired.resolve(fullMessage("Retired body."));
      await flushDeferredRowPrune();
      expect(updates).not.toHaveBeenCalled();
      expect(pane.textContent).not.toContain("Retired body.");
    }

    current.resolve(fullMessage("Current body."));
    await shows(pane, "Current body.");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("retires a disconnected pane's bodies without invalidating a surviving split pane", async () => {
    const load = resolvedLoader("Original answer.");
    const first = mountTranscript("recovery-split-first", load);
    await shows(first, "Original answer.");
    const sibling = mountTranscript("recovery-split-second", load);
    await shows(sibling, "Original answer.");
    const loadedRequests = load.mock.calls.length;

    first.remove();
    await render(sibling);
    expect(sibling.textContent).toContain("Original answer.");
    expect(load).toHaveBeenCalledTimes(loadedRequests);

    load.mockResolvedValue(fullMessage("Recovered after remount."));
    const replacement = mountTranscript("recovery-split-first", load);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(loadedRequests + 1));
    await shows(replacement, "Recovered after remount.");
    expect(sibling.textContent).toContain("Original answer.");
  });

  it.each(["session", "agent"] as const)("scopes recovery to the requested %s", async (scope) => {
    const load = resolvedLoader("First scope.");
    const pane = mountTranscript("recovery-routing", load, "global");
    await shows(pane, "First scope.");
    await searchTranscript(pane, "First scope");
    expect(bubble(pane)?.textContent).toContain("First scope.");

    load.mockResolvedValue(fullMessage("Second scope."));
    await render(
      pane,
      scope === "session" ? { sessionKey: "agent:work:other" } : { fullMessageAgentId: "other" },
    );
    expect(bubble(pane)).toBeNull();
    toggleTranscriptSearch(pane.props.paneId);
    await shows(pane, "Second scope.");
    expect(load).toHaveBeenLastCalledWith({
      sessionKey: pane.props.sessionKey,
      agentId: pane.props.fullMessageAgentId,
      messageId: "assistant-full-1",
    });
    await searchTranscript(pane, "First scope");
    expect(bubble(pane)).toBeNull();
    await searchTranscript(pane, "Second scope");
    expect(bubble(pane)?.textContent).toContain("Second scope.");
  });

  it("keeps recovered pending-input text until that input leaves the source", async () => {
    const load = resolvedLoader("Accepted input.");
    const pane = mountTranscript("recovery-pending-input", load);
    const pendingInputs: ChatThreadProps["pendingInputs"] = [
      {
        id: "accepted-1",
        acceptedAt: 1_000,
        state: "queued",
        message: {
          ...previewMessage,
          role: "user",
          __openclaw: { id: "pending:accepted-1", truncated: true },
        },
      },
    ];
    pane.props.messages = [];
    pane.props.pendingInputs = pendingInputs;
    await shows(pane, "Accepted input.");
    await render(pane);
    expect(load).toHaveBeenCalledOnce();
    expect(pane.textContent).toContain("Accepted input.");
    await searchTranscript(pane, "Accepted input");
    expect(bubble(pane)?.textContent).toContain("Accepted input.");

    await render(pane, { pendingInputs: [] });
    load.mockResolvedValue(fullMessage("Revisited input."));
    await render(pane, { pendingInputs });
    expect(bubble(pane)).toBeNull();
    toggleTranscriptSearch(pane.props.paneId);
    await shows(pane, "Revisited input.");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("recovers a saved long user message for display, copy and reload", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator);
    const prompt = `${"Long pasted log line.\n".repeat(500)}USER_PROMPT_END`;
    const source = {
      role: "user",
      content: `${prompt.slice(0, 8000)}\n...(truncated)...`,
      __openclaw: { id: "user-full-1", truncated: true },
      timestamp: 1_000,
    };
    const cache: ChatMessageCache = new Map();
    const host = {
      assistantAgentId: "work",
      settings: { gatewayUrl: "wss://cache.example" },
      client: { recoveryScope: "operator-a", recoveryScopeReady: true },
    };
    const target = { sessionKey: "agent:work:main", agentId: "work" };
    cacheChatSessionSnapshot(cache, host, target, {
      messages: [source],
      pagination: { hasMore: false },
      sessionId: "physical-session",
    });
    const load = vi
      .fn<SidebarFullMessageLoader>()
      .mockResolvedValue({ ok: true, message: { role: "user", content: prompt } });
    const pane = document.createElement("test-recovery-transcript") as RecoveryTranscriptElement;
    pane.props = threadProps("recovery-user", target.sessionKey, [source], {
      fullMessageAgentId: target.agentId,
      displayFacts: createChatDisplayFacts(cache, host, target),
      loadFullAssistantMessage: load,
    });
    document.body.append(pane);
    await shows(pane, "USER_PROMPT_END");
    expect(load).toHaveBeenCalledExactlyOnceWith({
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      messageId: "user-full-1",
      maxChars: 8_000_000,
    });
    expect(pane.textContent).not.toContain("...(truncated)...");
    expectDefined(
      pane.querySelector<HTMLButtonElement>(".chat-group.user .chat-copy-btn"),
      "user copy button",
    ).click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(prompt));
    pane.remove();

    const reloaded = document.createElement(
      "test-recovery-transcript",
    ) as RecoveryTranscriptElement;
    reloaded.props = threadProps("recovery-user-reload", target.sessionKey, [source], {
      fullMessageAgentId: target.agentId,
      displayFacts: createChatDisplayFacts(cache, host, target),
    });
    document.body.append(reloaded);
    await shows(reloaded, "USER_PROMPT_END");
    expect(load).toHaveBeenCalledOnce();
  });

  it("withholds Copy while a capped user message loads and retries a still-shortened read", async () => {
    const prompt = `${"Long pasted log line.\n".repeat(400)}USER_PROMPT_END`;
    const source = {
      role: "user",
      content: `${prompt.slice(0, 8000)}\n...(truncated)...`,
      __openclaw: { id: "user-partial-1", truncated: true },
      timestamp: 1_000,
    };
    const cache: ChatMessageCache = new Map();
    const host = {
      assistantAgentId: "work",
      settings: { gatewayUrl: "wss://cache.example" },
      client: { recoveryScope: "operator-a", recoveryScopeReady: true },
    };
    const target = { sessionKey: "agent:work:main", agentId: "work" };
    const displayFacts = createChatDisplayFacts(cache, host, target);
    const pending = createDeferred<FullMessageResult>();
    const load = vi.fn<SidebarFullMessageLoader>().mockImplementation(() => pending.promise);
    const pane = document.createElement("test-recovery-transcript") as RecoveryTranscriptElement;
    pane.props = threadProps("recovery-user-partial", target.sessionKey, [source], {
      fullMessageAgentId: target.agentId,
      displayFacts,
      loadFullAssistantMessage: load,
    });
    document.body.append(pane);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await shows(pane, "Long pasted log line.");
    const copy = () => pane.querySelector<HTMLButtonElement>(".chat-group.user .chat-copy-btn");
    expect(copy()).toBeNull();
    const shortened: FullMessageResult = {
      ok: true,
      message: {
        role: "user",
        content: `${prompt.slice(0, 9000)}\n...(truncated)...`,
        __openclaw: { id: "user-partial-1", truncated: true, reason: "display-cap" },
      },
    };
    load.mockResolvedValue(shortened);
    pending.resolve(shortened);
    await shows(pane, "Couldn’t load the full message. Try again.");
    expect(displayFacts?.forRow("user-partial-1")?.read()?.facts?.recoveredMessage).toBeUndefined();
    load.mockResolvedValue({ ok: true, message: { role: "user", content: prompt } });
    expectDefined(
      pane.querySelector<HTMLButtonElement>(".chat-message-load-error__retry"),
      "full-message retry",
    ).click();
    await shows(pane, "USER_PROMPT_END");
    expect(copy()).not.toBeNull();
  });

  it("renders a recovered user message beyond the inline Markdown limit", async () => {
    const prompt = `${"Long pasted log line.\n".repeat(7_000)}USER_PROMPT_END`;
    const load = vi
      .fn<SidebarFullMessageLoader>()
      .mockResolvedValue({ ok: true, message: { role: "user", content: prompt } });
    const source = {
      role: "user",
      content: `${prompt.slice(0, 8000)}\n...(truncated)...`,
      __openclaw: { id: "user-document-1", truncated: true },
      timestamp: 1_000,
    };
    const pane = document.createElement("test-recovery-transcript") as RecoveryTranscriptElement;
    pane.props = threadProps("recovery-user-document", "agent:work:main", [source], {
      fullMessageAgentId: "work",
      loadFullAssistantMessage: load,
    });
    document.body.append(pane);
    await shows(pane, "USER_PROMPT_END", 10_000);
    expect(load).toHaveBeenCalledExactlyOnceWith({
      sessionKey: "agent:work:main",
      agentId: "work",
      messageId: "user-document-1",
      maxChars: 8_000_000,
    });
  });

  it("stops searching recovered text when the source is no longer capped", async () => {
    const load = resolvedLoader("Recovered body.");
    const pane = mountTranscript("recovery-replaced-source", load);
    await shows(pane, "Recovered body.");
    await searchTranscript(pane, "Recovered body");
    expect(bubble(pane)?.textContent).toContain("Recovered body.");

    await render(pane, {
      messages: [
        {
          ...previewMessage,
          content: "Current source body.",
          __openclaw: { id: "assistant-full-1" },
        },
      ],
    });
    expect(bubble(pane)).toBeNull();
    await searchTranscript(pane, "Current source body");
    expect(bubble(pane)?.textContent).toContain("Current source body.");
    expect(load).toHaveBeenCalledOnce();
  });
});
