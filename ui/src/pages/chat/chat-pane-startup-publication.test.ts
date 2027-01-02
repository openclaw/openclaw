/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import { renderChatPropsInto } from "./chat-view.test-helpers.ts";

const session = (key: string): GatewaySessionRow => ({
  key: `agent:main:${key}`,
  sessionId: key,
  agentId: "main",
  kind: "direct",
  updatedAt: 1,
});

it("publishes placement status without admitting another transcript message", async () => {
  const row = session("placement-publication");
  const sessionKey = row.key;
  const mounted = createMountedPanes([row]);
  let status: ApplicationPlacementStartupStatus | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: ApplicationPlacementStartupStatus | null) => {
    status = next;
    listeners.forEach((listener) => listener());
    flush();
  };
  vi.spyOn(mounted.context.placementStartup, "get").mockImplementation(() => status);
  vi.spyOn(mounted.context.placementStartup, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const pane = mounted.mount(sessionKey);
  await refreshPane(pane);
  await waitForSolid(() => expect(pane.querySelector("textarea")).not.toBeNull());

  publish({
    sessionKey,
    phase: "failed",
    startedAt: 1,
    error: "Synthetic placement startup failed",
  });
  await waitForSolid(() =>
    expect(pane.textContent).toContain("Synthetic placement startup failed"),
  );
  expect(pane.state.chatMessages).toEqual([]);

  publish(null);
  expect(pane.textContent).not.toContain("Synthetic placement startup failed");
});

async function mountPlacement(
  row: GatewaySessionRow,
  history: (method: string, params: unknown) => unknown,
) {
  const sessionKey = row.key;
  const sent = createDeferred<{ runId: string; status: string }>();
  const sending = createDeferred();
  const mounted = createMountedPanes([row], "main", undefined, {
    "chat.history": history,
    "chat.startup": history,
    "chat.send": () => {
      sending.resolve();
      return sent.promise;
    },
  });
  const pane = mounted.mount(sessionKey);
  await refreshPane(pane);
  const client = mounted.context.gateway.snapshot.client!;
  const start = async (messageId: string, mode: "recover" | "retry", createdAt: number) => {
    mounted.context.placementStartup.start({
      recovery: {
        sessionKey,
        sessionId: row.sessionId,
        messageId,
        message: "Initial task",
        target: { kind: "profile", profileId: "synthetic-worker" },
        agentId: "main",
        gatewayUrl: mounted.context.gateway.connection.gatewayUrl,
        recoveryScope: client.recoveryScope,
        phase: "sending",
      },
      persistRecovery: false,
      mode,
      createdAt,
    });
    await sending.promise;
  };
  return { pane, mounted, client, start, sent };
}

it.each(["recover", "retry"] as const)(
  "keeps the placement attempt clock through %s acknowledgment and timed history",
  async (mode) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    using clock = vi.spyOn(Date, "now").mockReturnValue(38_000);
    const row = session(`placement-${mode}`);
    const runId = "first-input";
    let running = false;
    const history = () => ({
      messages: [],
      sessionId: row.sessionId,
      sessionInfo: running
        ? {
            ...row,
            status: "running",
            hasActiveRun: true,
            activeRunIds: [runId],
            activeRunStart: { runId, startedAt: 98_000 },
          }
        : row,
      inFlightRun: running ? { runId, text: "", startedAt: 98_000 } : undefined,
    });
    const { pane, mounted, start, sent } = await mountPlacement(row, history);
    await start(runId, mode, mode === "retry" ? 1_000 : 38_000);
    clock.mockReturnValue(100_000);
    vi.advanceTimersByTime(1_000);
    if (mode === "retry") {
      handleChatGatewayEvent(pane.state, {
        sessionKey: row.key,
        runId,
        state: "delta",
        message: { role: "assistant", content: [{ type: "text", text: "" }] },
      });
      expect(pane.state.chatRunId).toBe(runId);
    }
    const elapsed = () => pane.querySelector(".chat-working-indicator__elapsed")?.textContent;
    await waitForSolid(() => expect(elapsed()).toBe("1m 2s"));
    clock.mockReturnValue(103_000);
    running = true;
    sent.resolve({ runId, status: "started" });
    await waitForSolid(() => expect(mounted.context.placementStartup.get(row.key)).toBeNull());
    await refreshPane(pane);
    expect(pane.state.chatRunId).toBe(runId);
    const container = createApplicationContextProvider(mounted.context);
    renderChatPropsInto(container, pane.render().sessionChat!, mounted.context);
    await waitForSolid(() =>
      expect(container.querySelector(".chat-working-indicator__elapsed")?.textContent).toBe(
        "1m 5s",
      ),
    );
  },
);

it("retires a replayed first prompt already collected into loaded history after its duplicate ACK", async () => {
  const row = session("collected-startup");
  const sessionKey = row.key;
  const messageId = "collected-first-input";
  const aggregate = {
    role: "user",
    content: [{ type: "text", text: "Collected initial task and follow-up" }],
    __openclaw: {
      id: "aggregate-input",
      seq: 1,
      idempotencyKey: "followup-collect:session:batch",
    },
  };
  const history = (_method: string, params: unknown) => ({
    messages: [aggregate],
    sessionId: row.sessionId,
    sessionInfo: { ...row, hasActiveRun: false },
    pendingInputs: { items: [], total: 0 },
    inputReceipts:
      params &&
      typeof params === "object" &&
      "inputRunIds" in params &&
      Array.isArray(params.inputRunIds) &&
      params.inputRunIds.includes(messageId)
        ? [{ runId: messageId, state: "consumed", consumedByEventId: "aggregate-input" }]
        : [],
  });
  const { pane, mounted, client, start, sent } = await mountPlacement(row, history);
  expect(pane.state.chatMessages).toEqual([aggregate]);
  await start(messageId, "recover", 1);
  sent.resolve({ runId: messageId, status: "ok" });
  await waitForSolid(() => {
    expect(mounted.context.placementStartup.get(sessionKey)).toBeNull();
    expect(pane.state.chatMessages).toEqual([aggregate]);
    expect(mounted.context.chatSubmissions.readInitial(sessionKey, client)?.pending).toBe(false);
    expect(pane.state.chatRunId).toBeNull();
  });
});
