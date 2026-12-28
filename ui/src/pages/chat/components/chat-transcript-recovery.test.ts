/* @vitest-environment jsdom */

import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { prepareChatHistoryResponsePage } from "../../../../../src/gateway/chat-history-response-page.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import { sessionListResult } from "../../../test-helpers/chat-model.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createGatewayBrowserClientFixture } from "../chat-application-context.test-support.ts";
import { chatHistoryRequests } from "../chat-history-state.ts";
import { createRefreshChatPane } from "../chat-pane-history.test-support.ts";
import { createSidebarFullMessageLoader } from "../chat-pane-sidebar-layout.ts";
import { resetChatViewState } from "../chat-view-state.test-support.ts";
import {
  cacheChatSessionSnapshot,
  createChatDisplayFacts,
  readChatSessionSnapshot,
  resolveChatSnapshotKey,
  type ChatMessageCache,
} from "../session-message-cache.ts";
import { createSnapshotRecord, parseSnapshotRecord } from "../session-snapshot-record.ts";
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
const shows = (pane: RecoveryTranscriptElement, text: string) =>
  vi.waitFor(() => expect(pane.textContent).toContain(text));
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
  loadFullAssistantMessage: SidebarFullMessageLoader | null,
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
  return input;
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
    await vi.waitFor(() =>
      expect(recovery.get("assistant-full-1")).toMatchObject({ status: "loaded", markdown }),
    );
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

  it("restores saved oversized prompts alongside replies, not ordinary user previews", async () => {
    const message = {
      role: "user",
      content: `Recovered prompt ${"x".repeat(160_000)} PROMPT_END ![remote](https://example.test/image.png)`,
    };
    const load = vi.fn<SidebarFullMessageLoader>(async ({ messageId }) =>
      messageId === "prompt" ? { ok: true, message } : fullMessage("Recovered reply"),
    );
    const pane = mountTranscript("mixed", load);
    const fact = { read: () => ({ scope: "prompt", facts: undefined }), write: vi.fn() };
    pane.props.displayFacts = { forRow: (id) => (id === "prompt" ? fact : undefined) };
    const user = { role: "user", content: "Preview" };
    const oversized = { truncated: true, reason: "oversized" };
    const bounded = { ...oversized, boundedTail: true };
    pane.props.messages = [
      { ...user, __openclaw: { id: "prompt", ...bounded } },
      previewMessage,
      { ...user, __openclaw: { id: "ordinary", ...oversized } },
      { ...user, __openclaw: { id: "draft", ...bounded, kind: "pending-send" } },
      { ...user, __openclaw: { id: "legacy", truncated: true } },
    ];
    await shows(pane, "Recovered reply");
    const row = (id: string) => pane.querySelector(`[data-entry-id="${id}"]`)!;
    await vi.waitFor(() => expect(row("prompt").textContent).toContain("PROMPT_END"));
    expect(pane.querySelector('[data-entry-id="prompt"] img')).toBeNull();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const group = row("prompt").closest(".chat-group")!;
    group.querySelector<HTMLButtonElement>(".chat-copy-btn")!.click();
    await waitForSolid(() => expect(writeText).toHaveBeenCalledWith(message.content));
    expect(row("legacy").textContent).toContain(user.content);
    expect(row("ordinary").textContent).toContain("This message is too large to display here.");
    expect(fact.write).toHaveBeenCalledWith({ recoveredMessage: { source: "Preview", message } });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each(["intact", "collapsed", "final", "commentary", "large"])(
    "keeps saved reply parts searchable and copyable: %s",
    async (scenario) => {
      const cap = scenario === "intact" ? 64 : 8;
      const large = scenario === "large";
      const commentary = "Checking " + "a".repeat(6153);
      const final = "Finished " + "b".repeat(large ? 160_000 : 4985) + " FINAL_END";
      const transcriptPosition = { source: "transcript", rawSeq: 2 };
      const meta = { id: "answer", seq: 2, transcriptPosition };
      const base = { role: "assistant", timestamp: 1000, __openclaw: meta };
      const segment = { source: "segment", itemId: "progress", replacementText: commentary };
      const parts = [
        { ...base, content: commentary, openclawStreamFallback: segment },
        { ...base, content: final },
      ];
      const { messages } = prepareChatHistoryResponsePage(
        { messages: parts },
        { entry: undefined, maxHistoryBytes: cap * 1024, messageId: undefined },
      );
      expect(messages).toHaveLength(cap === 8 ? 1 : 2);
      if (scenario === "final" || scenario === "commentary") {
        const intact = scenario === "final" ? 0 : 1;
        messages.splice(intact, 0, parts[intact]);
      }
      const sessionId = "physical-session";
      const target = { sessionKey: "agent:work:main", agentId: "work" };
      const marker = messages[0];
      const partial = [parts[0], marker];
      const block = (text: string) => ({ type: "text", text });
      const textSignature = JSON.stringify({ v: 1, id: "output", phase: "final_answer" });
      const signed = { ...block(final), textSignature };
      const reply = { ...base, content: [block(commentary), signed] };
      const history = (rows: unknown[]) => ({ sessionId, messages: rows });
      let page: unknown = history(large ? partial : parts);
      let exact: FullMessageResult = large ? { ok: true, message: reply } : fullMessage(final);
      const request = vi.fn((method: string, _params?: unknown): unknown => {
        state.chatHistoryPagination = { hasMore: false };
        if (method !== "chat.history") {
          return exact;
        }
        return page instanceof Error ? Promise.reject(page) : page;
      });
      const client = createGatewayBrowserClientFixture({ request });
      const { state, context } = createRefreshChatPane(client);
      state.sessionKey = target.sessionKey;
      state.currentSessionId = sessionId;
      state.sessionsResult = sessionListResult(1, [
        { key: state.sessionKey, sessionId, kind: "direct", updatedAt: 1, lifecycleRevision: "v1" },
      ]);
      state.chatMessages = [previewMessage, ...messages];
      const cache = state.chatMessagesBySession;
      const snapshot = { messages, pagination: { hasMore: false } as const, sessionId };
      cacheChatSessionSnapshot(cache, state, target, snapshot);
      const load = createSidebarFullMessageLoader(state, context.gateway);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      for (const mode of large ? ["load", "warm"] : ["load", "warm", "offline"]) {
        const pane = mountTranscript("saved-parts", mode === "offline" ? null : load);
        await render(pane, {
          messages,
          displayFacts: mode === "warm" ? undefined : createChatDisplayFacts(cache, state, target),
          runActive: true,
          runId: "current",
          stream: "Live answer",
          streamStartedAt: 2000,
        });
        await vi.dynamicImportSettled();
        await shows(pane, scenario === "commentary" ? "Checking" : "Finished");
        if (large) {
          await shows(pane, "FINAL_END");
        }
        for (const body of [commentary, final]) {
          const input = await searchTranscript(pane, body.slice(0, 8));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          await pane.settleUpdates();
          expect(pane.querySelectorAll(".chat-copy-btn")).toHaveLength(1);
          pane.querySelector<HTMLButtonElement>(".chat-copy-btn")!.click();
          await waitForSolid(() => expect(writeText).toHaveBeenLastCalledWith(body));
        }
        toggleTranscriptSearch(pane.props.paneId);
        await shows(pane, "Live answer");
        pane.remove();
      }
      expect(request).toHaveBeenCalledTimes(large ? 2 : cap === 8 ? 1 : 0);
      if (scenario === "collapsed") {
        const anchor = { sessionKey: target.sessionKey, sessionId, messageId: "answer", limit: 1 };
        expect(request.mock.calls[0]?.slice(0, 2)).toMatchObject(["chat.history", anchor]);
        const detail = { ...target, messageId: "answer", maxChars: 8_000_000 };
        expect(await load!(detail)).toEqual(fullMessage(final));
        state.chatDisplayedLeafEntryId = "next";
        const moved = { ...transcriptPosition, rawSeq: 3 };
        const wrong = { ...parts[1]!, __openclaw: { ...meta, transcriptPosition: moved } };
        const read = (next: unknown) => {
          page = next;
          request.mockClear();
          return load!({ ...detail, source: marker });
        };
        expect(await read(history([parts[0], wrong]))).toBeNull();
        const combined = { ...base, content: [block(commentary), block(final), block("more")] };
        const media = [{ path: "media://inbound/preview", contentType: "image/png" }];
        const tail = { ...base, __openclaw: { ...meta, media }, content: [signed] };
        const fallback = async (next: unknown, message: unknown = combined) => {
          exact = { ok: true, message };
          const result = await read(next);
          expect(request.mock.calls.map(([method]) => method)).toEqual([
            "chat.history",
            "chat.message.get",
          ]);
          expect(request.mock.calls[1]?.[1]).toMatchObject({ sessionId, messageId: "answer" });
          return result?.message;
        };
        for (const group of [messages, [marker, marker], [marker, parts[1]], partial]) {
          expect(await fallback(history(group))).toEqual(combined);
        }
        const message = { ...reply, __openclaw: { ...meta, media } };
        expect(await fallback(history(partial), message)).toEqual([parts[0], tail]);
        state.chatDisplayedLeafEntryId = "fallback";
        expect(await fallback(history([]))).toEqual(combined);
        const unavailable = new GatewayRequestError({ code: "UNAVAILABLE" });
        expect(await fallback(unavailable)).toEqual(combined);
        const timeout = (method: string) =>
          new GatewayProtocolRequestTimeoutError({ method, timeoutMs: 1000, requestSent: true });
        const invalid = (reason?: string) =>
          new GatewayRequestError({ code: "INVALID_REQUEST", message: reason });
        for (const denied of [
          invalid(`Session "${target.sessionKey}" was not found.`),
          invalid("sessionId does not belong to sessionKey"),
          invalid(),
          timeout("chat.message.get"),
          new GatewayRequestError({ code: "NOT_FOUND" }),
          { ...history([]), windowReset: true },
          { sessionId: "wrong", messages: [] },
          new GatewayRequestError({ code: "FORBIDDEN" }),
        ]) {
          const result = await read(denied);
          expect(request).toHaveBeenCalledTimes(1);
          expect(result).toBeNull();
        }
        chatHistoryRequests(state).windowReset = { isCurrent: () => true };
        expect(await read(history(parts))).toBeNull();
        expect(request).not.toHaveBeenCalled();
        delete chatHistoryRequests(state).windowReset;
        exact = { ok: true, message: { ...combined, __openclaw: { ...meta, id: "wrong" } } };
        expect(await read(history([]))).toBeNull();
        expect(request.mock.calls[1]?.[0]).toBe("chat.message.get");
        const pending = createDeferred<ReturnType<typeof history>>();
        const stale = read(pending.promise);
        await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
        state.chatDisplayedLeafEntryId = "moved";
        pending.resolve(history(parts));
        expect(await stale).toBeNull();
        expect(request).toHaveBeenCalledOnce();
        state.chatDisplayedLeafEntryId = "fallback";
        const sessionInfo = { sessionId: "successor", activeLeafEntryId: "successor-leaf" };
        state.sessionsResult.sessions[0]!.sessionId = sessionInfo.sessionId;
        expect((await read({ ...history(parts), sessionInfo }))?.message).toEqual(parts);
      }
    },
  );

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

  it("keeps the preview through bounded retries and recovers on manual retry", async () => {
    const load = vi.fn<SidebarFullMessageLoader>().mockRejectedValue(new Error("offline"));
    const pane = mountTranscript("recovery-unavailable", load);
    await shows(pane, "Couldn’t load the full message. Try again.");
    expect(load).toHaveBeenCalledTimes(3);
    expect(pane.textContent).toContain("Preview");
    expect(pane.textContent).toContain("...(truncated)...");
    expect(pane.querySelector(".chat-message-disclosure__toggle")).toBeNull();

    load.mockResolvedValue(fullMessage("Available after retry."));
    expectDefined(
      pane.querySelector<HTMLButtonElement>(".chat-message-load-error__retry"),
      "full-message retry",
    ).click();
    await shows(pane, "Available after retry.");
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
