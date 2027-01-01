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
  { duplicate: false, sendDelayMs: 0 },
  { duplicate: true, sendDelayMs: 0 },
  { duplicate: false, sendDelayMs: 9_000 },
])(
  "observes fresh traffic with send delay $sendDelayMs and late duplicate $duplicate",
  async ({ duplicate, sendDelayMs }) => {
    vi.useFakeTimers({ now: 0 });
    vi.stubEnv("OPENCLAW_QA_MATRIX_NO_REPLY_WINDOW_MS", "8000");
    const roomId = "!room:matrix-qa.test";
    const pending: Array<{ at: number; body: string; id: string }> = [];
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
        const sent = JSON.parse(init.body) as { body: string };
        const marker = sent.body.slice(sent.body.lastIndexOf(" ") + 1);
        if (!restarted) {
          firstMarker = marker;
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
    await vi.advanceTimersByTimeAsync(85_000);
    expect(context.observedEvents.map((event) => event.eventId)).toContain("$fresh-reply");
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    if (!duplicate) {
      expect(completed).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(3_001);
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
