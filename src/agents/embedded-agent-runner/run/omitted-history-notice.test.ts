import { afterEach, expect, it, vi } from "vitest";
import { BOUNDED_CONTEXT_NOTICE } from "../../../context-engine/transcript-byte-limit.js";
import { onAgentEvent } from "../../../infra/agent-events.js";
import { reportOmittedHistory } from "./omitted-history-notice.js";

let stop: (() => void) | undefined;
afterEach(() => stop?.());

it("sends the omitted history notice to the UI and the channel without failing the reply", async () => {
  const seen: unknown[] = [];
  stop = onAgentEvent((event) => seen.push(event));
  const channel = vi.fn(async () => {
    throw new Error("channel offline");
  });
  await expect(
    reportOmittedHistory({
      runId: "omitted-history",
      sessionKey: "agent:main:main",
      onAgentEvent: channel,
    }),
  ).resolves.toBeUndefined();
  const notice = {
    stream: "compaction",
    sessionKey: "agent:main:main",
    data: { phase: "context_bounded", message: BOUNDED_CONTEXT_NOTICE },
  };
  expect(seen).toMatchObject([{ runId: "omitted-history", ...notice }]);
  expect(channel).toHaveBeenCalledWith(expect.objectContaining(notice));
});
