import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../templating.js";
import type { GetReplyOptions } from "../types.js";
import { emptyConfig } from "./dispatch-from-config.shared.test-harness.js";
import {
  describe2BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);

describe("unconfirmed steered input", () => {
  beforeEach(describe2BeforeEach0);

  it("does not send a missing-answer notice when the active run holds the input", async () => {
    setNoAbort();
    const deliver = vi.fn(async () => {});
    const dispatcher = createReplyDispatcher({ deliver });
    // A run that left several steered messages unread already sent its one notice.
    const result = await dispatchReplyFromConfig({
      ctx: buildTestCtx({ ChatType: "direct" }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver: async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        const runState = resolveReplyOperationRunState(opts);
        if (!runState) {
          throw new Error("expected reply operation run state");
        }
        runState.admission = { status: "skipped", reason: "question-response-indeterminate" };
        return undefined;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(deliver).not.toHaveBeenCalled();
    expect(result.noVisibleReplyFallbackDelivered).toBeUndefined();
    expect(result.noVisibleReplyFallbackEligible).toBeUndefined();
  });
});
