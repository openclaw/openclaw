import { afterEach, expect, it, vi } from "vitest";
import { mockMatrixQaHttp } from "../substrate/http.test-support.js";
import { createMatrixQaE2eeTestContext } from "./scenario-runtime-e2ee.test-helpers.js";
import { runStaleSyncReplayDedupeScenario } from "./scenario-runtime-restart.js";

// mock-isolation: Exercise live flow timing without the Gateway-owned SQLite files.
vi.mock("./scenario-runtime-state-files.js", () => ({
  waitForMatrixSyncStoreWithCursor: async () => ({
    cursor: "stale",
    pathname: "unused-state",
    stateKey: "current",
  }),
  waitForMatrixIngressCompletion: async () => undefined,
  rewriteMatrixSyncStoreCursor: async () => undefined,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  { duplicate: false, sendDelayMs: 0, rejectSend: false },
  { duplicate: true, sendDelayMs: 0, rejectSend: false },
  { duplicate: false, sendDelayMs: 9_000, rejectSend: false },
  { duplicate: false, sendDelayMs: 0, rejectSend: true },
  { duplicate: true, sendDelayMs: 20_000, rejectSend: false },
])(
  "observes fresh traffic with send delay $sendDelayMs and late duplicate $duplicate, rejected: $rejectSend",
  async ({ duplicate, sendDelayMs, rejectSend }) => {
    vi.useFakeTimers({ now: 0 });
    vi.stubEnv("OPENCLAW_QA_MATRIX_NO_REPLY_WINDOW_MS", "8000");
    const roomId = "!room:matrix-qa.test";
    const pending: Array<{ at: number; body: string; id: string }> = [];
    let polls = 0;
    let activeRequests = 0;
    const stallRequest = async (signal: AbortSignal | null | undefined) => {
      if (!signal) {
        throw new Error("Expected a cancellable Matrix request");
      }
      activeRequests++;
      try {
        return await new Promise<Response>((_, reject) => {
          signal.throwIfAborted();
          signal.addEventListener("abort", () => reject(new Error("Matrix request aborted")), {
            once: true,
          });
        });
      } finally {
        activeRequests--;
      }
    };
    let restarted = false;
    let firstMarker = "";
    const context = createMatrixQaE2eeTestContext({
      gatewayStateDir: "unused-state",
      restartGatewayAfterStateMutation: async (mutate) => {
        await mutate({ stateDir: "unused-state" });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 79_000);
        });
        restarted = true;
        if (duplicate) {
          pending.push({ at: 86_000, body: firstMarker, id: "$duplicate" });
        }
      },
      timeoutMs: 90_000,
      topology: {
        defaultRoomId: roomId,
        defaultRoomKey: "stale-sync",
        rooms: [
          {
            key: "stale-sync",
            kind: "group",
            memberRoles: ["driver", "sut"],
            memberUserIds: ["@driver:matrix-qa.test", "@sut:matrix-qa.test"],
            name: "Stale sync",
            requireMention: true,
            roomId,
          },
        ],
      },
    });
    mockMatrixQaHttp(async (input, init) => {
      if (typeof input !== "string") {
        throw new Error("Expected the Matrix HTTP guard to pass a URL string");
      }
      const url = new URL(input);
      if (url.pathname.includes("/send/m.room.message/")) {
        if (typeof init?.body !== "string") {
          throw new Error("Expected Matrix message JSON");
        }
        if (restarted && rejectSend) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 100);
          });
          return Response.json({ error: "fresh send rejected" }, { status: 429 });
        }
        const sent = JSON.parse(init.body) as { body: string };
        const marker = sent.body.slice(sent.body.lastIndexOf(" ") + 1);
        if (!restarted) {
          firstMarker = marker;
        }
        if (restarted && duplicate && sendDelayMs) {
          return stallRequest(init?.signal);
        }
        pending.push({
          at: Date.now() + (restarted ? 4_000 : 0),
          body: marker,
          id: restarted ? "$fresh-reply" : "$first-reply",
        });
        if (restarted && sendDelayMs) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, sendDelayMs);
          });
        }
        return Response.json({ event_id: restarted ? "$fresh-driver" : "$first-driver" });
      }
      expect(url.pathname).toBe("/_matrix/client/v3/sync");
      if (restarted) {
        polls++;
        if (rejectSend) {
          return stallRequest(init?.signal);
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 1_000);
        });
      }
      const due = pending.filter((entry) => entry.at <= Date.now());
      for (const entry of due) {
        pending.splice(pending.indexOf(entry), 1);
      }
      return Response.json({
        next_batch: "batch-" + Date.now(),
        rooms: {
          join: {
            [roomId]: {
              timeline: {
                events: due.map(({ body, id }) => ({
                  content: { body, msgtype: "m.text" },
                  event_id: id,
                  sender: context.sutUserId,
                  type: "m.room.message",
                })),
              },
            },
          },
        },
      });
    });

    const completed = vi.fn();
    void runStaleSyncReplayDedupeScenario(context).then(completed, completed);
    if (rejectSend) {
      await vi.advanceTimersByTimeAsync(80_000);
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({ message: "fresh send rejected" }),
      );
      expect(polls).toBe(1);
      expect(activeRequests).toBe(0);
      const pollsAtFailure = polls;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(polls).toBe(pollsAtFailure);
      return;
    }
    await vi.advanceTimersByTimeAsync(85_000);
    if (duplicate && sendDelayMs) {
      expect(activeRequests).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            "Matrix stale sync cursor replayed an already handled event",
          ),
        }),
      );
      expect(activeRequests).toBe(0);
      return;
    }
    expect(context.observedEvents.map((event) => event.eventId)).toContain("$fresh-reply");
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    if (!duplicate) {
      expect(completed).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1_000);
    if (sendDelayMs) {
      expect(completed).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(2_001);
    if (duplicate) {
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            "Matrix stale sync cursor replayed an already handled event",
          ),
        }),
      );
    } else {
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.stringContaining("$fresh-reply"),
        }),
      );
    }
  },
);
