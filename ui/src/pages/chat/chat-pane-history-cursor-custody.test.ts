/* @vitest-environment jsdom */

import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import * as retry from "@openclaw/retry";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatEvent } from "../../../../packages/gateway-protocol/src/schema/logs-chat.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import type { GatewayRequestHandler } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import type { ChatHistoryResponse } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { hasAbortableSessionRun, isChatBusy } from "./run-lifecycle.ts";
import type { AgentEventPayload } from "./tool-stream-contract.ts";
import { buildToolStreamIdentity } from "./tool-stream-identity.ts";

let h: Awaited<ReturnType<typeof fixture>>;
const cleanup: Array<() => void> = [];
beforeEach(async () => {
  installTranscriptDomMocks();
  h = await fixture();
});
afterEach(async () => {
  for (const dispose of cleanup.splice(0).toReversed()) {
    dispose();
  }
  await h.finish();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetTranscriptTestDom();
});

const idle = {
  key: "agent:main:cursor-custody",
  agentId: "main",
  sessionId: "cursor-custody-session",
  kind: "direct",
  updatedAt: 100,
  snapshotAt: 100,
  hasActiveRun: false,
  activeRunIds: [],
} satisfies GatewaySessionRow;

function page(row: GatewaySessionRow = idle): ChatHistoryResponse {
  return {
    messages: [],
    sessionId: row.sessionId,
    sessionInfo: row,
    deltaCursor: "cursor-custody-before",
  };
}

function sampled(fields: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return { ...idle, snapshotAt: 200, ...fields };
}

function expectLive(state: ChatPageHost, live: Awaited<ReturnType<typeof h.start>>) {
  expect.soft(state).toMatchObject({ chatRunId: live.runId, chatStream: live.stream });
  expect.soft(state.toolStreamById.has(live.toolIdentity)).toBe(true);
  expect.soft(isChatBusy(state)).toBe(true);
  expect(state.chatRunStatus ?? null).toBeNull();
}

function delta(row: GatewaySessionRow): ChatHistoryResponse {
  return { kind: "delta", messages: [], sessionInfo: row, deltaCursor: "cursor-custody-after" };
}

async function fixture() {
  const responses: Array<ReturnType<typeof createDeferred<ChatHistoryResponse>>> = [];
  const pending: Promise<void>[] = [];
  const request = vi.fn<GatewayRequestHandler>((_method, params) =>
    asOptionalRecord(params)?.cursor ? delta(idle) : page(),
  );
  const mounted = createMountedPanes([idle], "main", undefined, {
    "chat.history": request,
    "chat.startup": request,
    "sessions.list": (_method, params) =>
      sessionsResult(asOptionalRecord(params)?.spawnedBy ? [] : [idle], 100),
  });
  await mounted.sessions.refresh({ agentId: "main", force: true });
  const pane = mounted.mount(idle.key);
  await refreshPane(pane);
  const state = pane.state;
  expect(state.currentSessionId).toBe(idle.sessionId);
  expect(state.chatRunId).toBeNull();
  return {
    ...mounted,
    state,
    request,
    arm() {
      const issued = createDeferred<Parameters<GatewayRequestHandler>>();
      const response = createDeferred<ChatHistoryResponse>();
      request.mockImplementationOnce((...args) => {
        issued.resolve(args);
        return response.promise;
      });
      responses.push(response);
      return { issued, response };
    },
    refresh(target = state) {
      const operation = refreshPageChat(target, {
        awaitHistory: true,
        deferBranches: true,
        scheduleScroll: false,
      });
      pending.push(operation);
      return operation;
    },
    async start(runId: string, target: ChatPageHost = state) {
      const stream = `${runId} is working.`;
      const toolCallId = `${runId}-read`;
      const identity = { sessionKey: idle.key, agentId: "main", runId };
      mounted.emitGatewayEvent("chat", {
        ...identity,
        seq: 1,
        state: "delta",
        deltaText: stream,
        message: { role: "assistant", content: [{ type: "text", text: stream }] },
      } satisfies ChatEvent);
      mounted.emitGatewayEvent("agent", {
        ...identity,
        seq: 2,
        stream: "tool",
        ts: 150,
        data: { phase: "start", name: "read", toolCallId, args: { path: "README.md" } },
      } satisfies AgentEventPayload);
      const toolIdentity = buildToolStreamIdentity(runId, toolCallId);
      await vi.dynamicImportSettled();
      await vi.waitFor(() => {
        expect(target.chatRunId).toBe(runId);
        expect(target.toolStreamById.has(toolIdentity)).toBe(true);
      });
      return { runId, stream, toolIdentity, tool: target.toolStreamById.get(toolIdentity) };
    },
    async finish() {
      for (const response of responses) {
        response.resolve(delta(idle));
      }
      await Promise.allSettled(pending);
      await vi.dynamicImportSettled();
    },
  };
}

it("renders incoming messages in order while the session list refresh is stalled", async () => {
  const visible = vi.waitFor(() => expect(h.pane.textContent).toMatch(/Order placed.*Order paid/s));
  const response = visible.then(() => sessionsResult([idle], 200));
  const list = vi.spyOn(h.state.client!, "request").mockReturnValueOnce(response);
  const refreshing = h.sessions.refresh({ agentId: "main", force: true });
  await vi.waitFor(() => expect(list.mock.calls[0]?.[0]).toBe("sessions.list"));
  const note = { sessionKey: idle.key, state: "final", seq: 0 };
  for (const content of ["Order placed", "Order paid"]) {
    const message = { role: "assistant", content };
    h.emitGatewayEvent("chat", { ...note, runId: "inject-" + content, message });
  }
  await Promise.all([response, refreshing]);
});

it.each(["previous-terminal", "identity-less"] as const)(
  "preserves a newer live run when an older %s cursor snapshot arrives",
  async (rowKind) => {
    const read = h.arm();
    const refresh = h.refresh();
    const [method, params] = await read.issued.promise;
    expect(method).toBe("chat.history");
    expect(params).toHaveProperty("cursor", "cursor-custody-before");
    const live = await h.start("run-after-cursor-issuance");
    read.response.resolve(
      delta(
        sampled(
          rowKind === "previous-terminal" ? { lastRunId: "previous-run", status: "done" } : {},
        ),
      ),
    );
    await refresh;
    expect(getChatHistoryLoadState(h.state).phase).toBe("committed");
    expectLive(h.state, live);
    expect.soft(h.state.toolStreamById.get(live.toolIdentity)).toBe(live.tool);
    expect.soft(hasAbortableSessionRun(h.state)).toBe(true);
  },
);

it.each(["fresh", "retry", "reset-fallback"] as const)(
  "retires custody observed at the history %s attempt without borrowing another run's outcome",
  async (attempt) => {
    const retryRequested = createDeferred();
    const resumeRetry = createDeferred();
    const sleep =
      attempt === "fresh"
        ? undefined
        : vi.spyOn(retry, "sleepWithAbort").mockImplementation(() => {
            retryRequested.resolve();
            return resumeRetry.promise;
          });
    cleanup.push(() => {
      resumeRetry.resolve();
      sleep?.mockRestore();
    });
    const initialRun = attempt === "fresh" ? await h.start("missed-terminal-run") : undefined;
    const first = h.arm();
    const next = attempt === "fresh" ? first : h.arm();
    const refresh = h.refresh();
    await first.issued.promise;
    const live = initialRun ?? (await h.start("run-between-history-attempts"));
    if (attempt === "retry") {
      first.response.reject(
        gatewayRequestError("UNAVAILABLE", "History is rebuilding", {
          retryable: true,
          retryAfterMs: 250,
          details: { method: "chat.history" },
        }),
      );
      await retryRequested.promise;
      resumeRetry.resolve();
    } else if (attempt === "reset-fallback") {
      first.response.resolve({ kind: "reset" });
    }
    const [, params] = await next.issued.promise;
    const row = sampled(
      attempt === "fresh"
        ? {
            lastRunId: "later-server-run",
            status: "failed" as const,
            lastRunError: "Only the later run failed.",
          }
        : { lastRunId: "later-run", status: "done" },
    );
    if (attempt === "reset-fallback") {
      expect(params).not.toHaveProperty("cursor");
      next.response.resolve(page(row));
    } else {
      if (attempt === "retry") {
        expect(params).toHaveProperty("cursor", "cursor-custody-before");
      }
      next.response.resolve(delta(row));
    }
    await refresh;
    expect(h.state).toMatchObject({ chatRunId: null, chatStream: null });
    expect(h.state.toolStreamById.has(live.toolIdentity)).toBe(false);
    expect(isChatBusy(h.state)).toBe(false);
    expect(h.state.chatRunStatus ?? null).toBeNull();
    if (attempt === "fresh") {
      expect(h.state.chatRunError ?? null).toBeNull();
    }
  },
);

it("does not transfer an already-issued cursor's custody to a later consumer", async () => {
  const first = h.mount(idle.key);
  const joining = h.mount(idle.key);
  await Promise.all([refreshPane(first), refreshPane(joining)]);
  await vi.dynamicImportSettled();
  expect(first.state.client).toBe(joining.state.client);
  expect(first.state.connectionEpoch).toBe(joining.state.connectionEpoch);
  expect(first.state.sessions).toBe(joining.state.sessions);
  const read = h.arm();
  const refreshFirst = h.refresh(first.state);
  await read.issued.promise;
  const live = await h.start("run-before-late-consumer", first.state);
  const issuedCount = h.request.mock.calls.length;
  const refreshJoining = h.refresh(joining.state);
  expect(getChatHistoryLoadState(joining.state).phase).toBe("in-flight");
  expect(h.request.mock.calls.length).toBe(issuedCount);
  read.response.resolve(delta(sampled({ lastRunId: "older-run", status: "done" })));
  await Promise.all([refreshFirst, refreshJoining]);
  for (const state of [first.state, joining.state]) {
    expectLive(state, live);
  }
});
