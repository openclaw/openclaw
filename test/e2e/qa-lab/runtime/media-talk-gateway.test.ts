import { expect, it, vi } from "vitest";
import { waitForTalkIdle } from "./media-talk-gateway.js";

it("waits for Talk operation settlement even after the message queue drains", async () => {
  const processing = { outcome: "processing", queueDepth: 0, reason: "message_completed" };
  const idle = { outcome: "idle", queueDepth: 0, reason: "reply_operation_ended" };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ events: [processing] })
    .mockResolvedValueOnce({ events: [processing, { ...idle, queueDepth: 1 }] })
    .mockResolvedValueOnce({ events: [processing, idle] });
  await expect(waitForTalkIdle({ call })).resolves.toEqual(idle);
  expect(call).toHaveBeenCalledTimes(3);
});
