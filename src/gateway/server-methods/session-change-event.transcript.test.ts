import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProjectedAgentRunIndex } from "../../infra/agent-run-registry.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { emitSessionsChanged, flushPendingSessionsChangedEvents } from "./session-change-event.js";
import type { GatewayRequestContext } from "./types.js";

let label = "first";

function createContext() {
  const projection = {
    get state() {
      return { rowContext: { projectedAgentRuns: buildProjectedAgentRunIndex() } };
    },
    ensureMaterialized: async () => {},
    withPreparedExactRows: async (_queries: unknown, consume: (read: unknown) => unknown) =>
      consume(projection),
    describe: ({ key }: { key: string }) => ({
      key,
      storeTarget: { storePath: "/nonexistent/sessions.sqlite" },
    }),
    present: ({ key }: { key: string }) => ({ key, label, sessionId: key + "-id" }),
  };
  return {
    broadcastToConnIds: vi.fn(),
    chatAbortControllers: new Map(),
    getRuntimeConfig: () => ({}),
    ...bindSessionRowProjection({}, () => projection as unknown as SessionRowProjection),
    getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
    mentionInbox: { invalidateAsync: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function emit(context: GatewayRequestContext, reason: string) {
  emitSessionsChanged(context, { reason, sessionKey: "agent:main:chat" });
  await vi.advanceTimersByTimeAsync(0);
}

function publishedReasons(context: GatewayRequestContext) {
  return vi
    .mocked(context.broadcastToConnIds)
    .mock.calls.filter(([event]) => event === "sessions.changed")
    .map(([, payload]) => payload as { reason?: string; label?: string });
}

beforeEach(() => {
  vi.useFakeTimers();
  label = "first";
});

afterEach(async () => {
  await flushPendingSessionsChangedEvents();
  vi.useRealTimers();
});

describe("sessions.changed transcript notices", () => {
  it("publishes a waiting transcript change before a newer notice of another kind", async () => {
    const context = createContext();

    await emit(context, "send");
    await emit(context, "agent.input.settled");
    label = "patched";
    await emit(context, "patch");
    await vi.advanceTimersByTimeAsync(100);

    const published = publishedReasons(context);
    expect(published.map(({ reason }) => reason)).toEqual(["send", "agent.input.settled", "patch"]);
    expect(published.at(-1)).toMatchObject({ label: "patched" });
  });

  it("still folds repeated notices of one kind into one trailing notice", async () => {
    const context = createContext();

    await emit(context, "patch");
    await emit(context, "agent.input.settled");
    await emit(context, "agent.input.settled");
    await vi.advanceTimersByTimeAsync(100);

    expect(publishedReasons(context).map(({ reason }) => reason)).toEqual([
      "patch",
      "agent.input.settled",
    ]);
  });

  it("lets a newer notice replace a waiting row change as before", async () => {
    const context = createContext();

    await emit(context, "create");
    await emit(context, "patch");
    await emit(context, "send");
    await vi.advanceTimersByTimeAsync(100);

    expect(publishedReasons(context).map(({ reason }) => reason)).toEqual(["create", "send"]);
  });
});
