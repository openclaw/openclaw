import { expect, it, vi } from "vitest";
import { onAgentEvent } from "../../../infra/agent-events.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { createStorageWait } from "./storage-wait-notice.js";

it.each([
  { messageChannel: "webchat", channelNotices: 0 },
  { messageChannel: "telegram", channelNotices: 1 },
])("tells $messageChannel about a full disk once", ({ messageChannel, channelNotices }) => {
  const live: unknown[] = [];
  const stop = onAgentEvent((event) => {
    if (event.runId === "full-disk-run") {
      live.push(event.data);
    }
  });
  const toChannel = vi.fn();
  const wait = createStorageWait(
    { runId: "full-disk-run", messageChannel, onAgentEvent: toChannel },
    [new AbortController().signal, undefined],
  );
  try {
    wait.onWait?.(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }));
    expect(live).toEqual([]);
    for (const code of ["SQLITE_FULL", "ENOSPC"]) {
      wait.onWait?.(Object.assign(new Error("full"), { code }));
    }
  } finally {
    stop();
  }

  expect(live).toEqual([{ phase: "warning", message: expect.stringContaining("disk is full") }]);
  expect(toChannel).toHaveBeenCalledTimes(channelNotices);
});

it("keeps the watchdog from stopping a turn that waits for space", () => {
  const replyOperation = createReplyOperation({
    sessionKey: "agent:main:full-disk",
    sessionId: "full-disk",
    resetTriggered: false,
  });
  const turn = new AbortController();
  const wait = createStorageWait({ runId: "full-disk-watchdog", replyOperation }, [turn.signal]);
  const startedAt = Date.now();
  const decideAfterHours = (hours: number) =>
    replyOperation.watchdog.decide(startedAt + hours * 60 * 60_000).action;
  const diskFull = Object.assign(new Error("full"), { code: "SQLITE_FULL" });
  try {
    expect(decideAfterHours(1)).toBe("stop");
    wait.onWait?.(diskFull);
    wait.onWait?.(diskFull);
    expect(decideAfterHours(2)).toBe("observe");
    wait.onDone?.();
    expect(decideAfterHours(3)).toBe("stop");
    wait.onWait?.(diskFull);
    turn.abort();
    expect(decideAfterHours(4)).toBe("stop");
  } finally {
    wait.onDone?.();
    replyOperation.complete();
  }
});
