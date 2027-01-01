/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import "./chat-history-held-gap.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(() => {
  installTranscriptDomMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetTranscriptTestDom();
});

const key = "agent:main:transcript-retry";
const sessionId = "transcript-retry";
const older = { role: "user", content: "Older message" };
const newer = { role: "assistant", content: "Newer message" };
const failure = (retryable: boolean) =>
  gatewayRequestError(retryable ? "UNAVAILABLE" : "INVALID_REQUEST", "Synthetic history failure", {
    retryable,
  });

async function mountFailedPane(options: { retryable?: boolean; subscription?: boolean } = {}) {
  const rows: [GatewaySessionRow] = [
    { key, agentId: "main", sessionId, kind: "direct", updatedAt: 10 },
  ];
  const gateway = {
    subscribe: () => {
      if (options.subscription) {
        throw failure(true);
      }
    },
    check: (_signal?: AbortSignal): unknown => {
      throw failure(options.retryable ?? true);
    },
    load: (): unknown => {
      throw failure(options.retryable ?? true);
    },
    checks: 0,
    loads: 0,
    recover() {
      this.subscribe = () => undefined;
      this.check = () => ({ messages: [newer], sessionId, sessionInfo: rows[0] });
      this.load = () => ({ messages: [older, newer], sessionId, sessionInfo: rows[0] });
    },
  };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const { context, sessions, mount } = createMountedPanes(rows, "main");
  const client = expectDefined(context.gateway.snapshot.client, "pane Gateway client");
  const request = client.request.bind(client);
  vi.spyOn(client, "request").mockImplementation(async (method, params, requestOptions) => {
    if (method === "sessions.messages.subscribe") {
      gateway.subscribe();
    }
    if (method === "chat.history" && asOptionalRecord(params)?.limit === 1) {
      gateway.checks += 1;
      return gateway.check(requestOptions?.signal);
    }
    if (method === "chat.history" || method === "chat.startup") {
      gateway.loads += 1;
      return gateway.load();
    }
    return request(method, params, requestOptions);
  });
  await sessions.refresh({ agentId: "main", force: true });
  const pane = mount(key);
  const refreshed = Promise.allSettled([refreshPane(pane)]);
  await vi.advanceTimersByTimeAsync(65_000);
  await refreshed;
  expect(getChatHistoryLoadState(pane.state).phase).toBe("failed");
  gateway.checks = 0;
  gateway.loads = 0;
  return { gateway, pane, visibility };
}

it.each([false, true])(
  "loads newer messages without a click once the Gateway answers (subscription=%s)",
  async (subscription) => {
    const { gateway, pane } = await mountFailedPane({ subscription });
    const shown = getChatHistoryLoadState(pane.state);
    for (let second = 0; second < 30; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getChatHistoryLoadState(pane.state)).toBe(shown);
      expect(pane.state.chatLoading).toBe(false);
    }
    expect(gateway.checks).toBe(3);
    expect(gateway.loads).toBe(0);
    gateway.recover();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(getChatHistoryLoadState(pane.state).phase).toBe("committed");
    expect(pane.state.chatMessages).toMatchObject([older, newer]);
  },
);

it("waits ten seconds between checks", async () => {
  const { gateway } = await mountFailedPane();
  for (let second = 0; second < 11 && gateway.checks === 0; second += 1) {
    await vi.advanceTimersToNextTimerAsync();
  }
  expect(gateway.checks).toBe(1);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(gateway.checks).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(gateway.checks).toBe(2);
});

it("keeps checking when the full load still fails", async () => {
  const { gateway, pane } = await mountFailedPane();
  gateway.check = () => ({ messages: [newer], sessionId });
  await vi.advanceTimersByTimeAsync(75_000);
  expect(gateway.checks).toBe(1);
  expect(gateway.loads).toBeGreaterThan(0);
  expect(getChatHistoryLoadState(pane.state).phase).toBe("failed");
  gateway.recover();
  await vi.advanceTimersByTimeAsync(21_000);
  expect(pane.state.chatMessages).toMatchObject([older, newer]);
});

it("shows a permanent refusal and stops checking", async () => {
  const { gateway, pane } = await mountFailedPane();
  gateway.check = () => {
    throw failure(false);
  };
  gateway.load = gateway.check;
  await vi.advanceTimersByTimeAsync(11_000);
  expect(getChatHistoryLoadState(pane.state)).toMatchObject({ phase: "failed", retryable: false });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(gateway.checks).toBe(1);
});

it("never checks after a refused load", async () => {
  const { gateway } = await mountFailedPane({ retryable: false });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(gateway.checks).toBe(0);
});

it.each(["hidden", "closed"])("cancels a running check when the chat is %s", async (outcome) => {
  const { gateway, pane, visibility } = await mountFailedPane();
  let signal: AbortSignal | undefined;
  gateway.check = (value) => {
    signal = value;
    return Promise.withResolvers<void>().promise;
  };
  await vi.advanceTimersByTimeAsync(11_000);
  expect(signal?.aborted).toBe(false);
  if (outcome === "hidden") {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  } else {
    pane.disconnectedCallback();
  }
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(gateway.checks).toBe(1);
});

it.each([true, false])(
  "restores live updates that fail after the chat has loaded (earlier failure retryable=%s)",
  async (retryable) => {
    const { gateway, pane } = await mountFailedPane();
    gateway.recover();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(getChatHistoryLoadState(pane.state).phase).toBe("committed");
    if (!retryable) {
      gateway.subscribe = () => {
        throw failure(false);
      };
      void syncSelectedSessionMessageSubscription(pane.state, { force: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getChatHistoryLoadState(pane.state)).toMatchObject({
        phase: "failed",
        retryable: false,
      });
    }
    gateway.subscribe = () => {
      throw failure(true);
    };
    void syncSelectedSessionMessageSubscription(pane.state, { force: true });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(getChatHistoryLoadState(pane.state)).toMatchObject({ phase: "failed", retryable: true });
    const missed = { role: "assistant", content: "Missed message" };
    const loaded = gateway.load;
    gateway.recover();
    gateway.load = () => ({ ...asOptionalRecord(loaded()), messages: [older, newer, missed] });
    await vi.advanceTimersByTimeAsync(301_000);
    expect(getChatHistoryLoadState(pane.state).phase).toBe("committed");
    expect(pane.state.chatMessages).toMatchObject([older, newer, missed]);
  },
);

it("starts with the short pause again when the chat is shown again", async () => {
  const { gateway, pane, visibility } = await mountFailedPane();
  gateway.check = () => ({ messages: [newer], sessionId });
  await vi.advanceTimersByTimeAsync(300_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(1_000);
  for (let second = 0; second < 90; second += 1) {
    if (getChatHistoryLoadState(pane.state).phase === "failed") {
      break;
    }
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(getChatHistoryLoadState(pane.state).phase).toBe("failed");
  gateway.checks = 0;
  await vi.advanceTimersByTimeAsync(11_000);
  expect(gateway.checks).toBe(1);
});
