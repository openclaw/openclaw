import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../types.js";
import { formatAbortReplyText } from "./abort.js";
import {
  createDispatcher,
  emptyConfig,
  mocks,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
} from "./dispatch-from-config.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);

describe("channel /stop reply", () => {
  beforeEach(describe0BeforeEach0);

  it.each([
    { stopped: "nothing", outcome: {}, text: "⚙️ Nothing was running." },
    {
      stopped: "only queued input",
      outcome: { queuedCancelled: 1 },
      text: "⚙️ Cancelled 1 queued message.",
    },
  ])("replies with what a fast abort stopped ($stopped)", async ({ outcome, text }) => {
    // The fast abort owner reports an idle or queue-only Stop as handled but not aborted.
    mocks.tryFastAbortFromMessage.mockResolvedValue({
      handled: true,
      aborted: false,
      stoppedSubagents: 0,
      failedSubagents: 0,
      ...outcome,
    });
    const dispatcher = createDispatcher();

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Body: "/stop" }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver: vi.fn(async () => ({ text: "hi" }) as ReplyPayload),
      formatAbortReplyTextResolver: formatAbortReplyText,
    });

    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text });
  });
});
