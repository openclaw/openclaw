import { expect, it, vi } from "vitest";
import {
  withCompletionFixture,
  installCompletionChannel,
} from "../cron/isolated-agent/current-session-completion.test-fixtures.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import * as storage from "../infra/outbound/delivery-queue-storage.js";
import { getChildLogger } from "../logging.js";
import { finalizeCronCompletionAnnouncement } from "./server-cron-completion.js";

it.each(["script", "command", "rejected"] as const)(
  "preserves the provider outcome when %s announcement bookkeeping fails",
  (kind) =>
    withCompletionFixture(async ({ params }) => {
      params.job.payload =
        kind === "command"
          ? { kind: "command", argv: ["echo", "report"] }
          : { kind: "script", script: "return { notify: 'report' };" };
      params.job.delivery = { mode: "announce", channel: "telegram", to: "12345" };
      const sendText = vi.fn(async () => {
        if (kind === "rejected") {
          throw new PlatformMessageNotDispatchedError("recipient rejected", {
            cause: undefined,
            retryable: false,
          });
        }
        return {
          channel: "telegram",
          messageId: "confirmed-report",
          target: { kind: "chat" as const, id: "12345" },
        };
      });
      installCompletionChannel("telegram", { deliveryMode: "direct", sendText });
      const ack = vi
        .spyOn(storage, "ackDelivery")
        .mockRejectedValueOnce(new Error("queue acknowledgment unavailable"));
      try {
        const result = await finalizeCronCompletionAnnouncement({
          job: params.job,
          deliveryAttemptFence: params.deliveryAttemptFence,
          text: "Original report",
          runSessionKey: params.runSessionKey,
          runStartedAtMs: params.runStartedAt,
          deps: params.deps,
          resolveCronAgent: () => ({ agentId: "main", cfg: params.cfgWithAgentDefaults }),
          logger: getChildLogger({ module: "cron-completion-ack-test" }),
          label: kind,
        });
        expect(sendText).toHaveBeenCalledOnce();
        if (kind === "rejected") {
          expect(result.delivered).toBe(false);
          expect(result).toMatchObject({ deliveryState: { status: "not-delivered" } });
        } else {
          expect(result).toMatchObject({
            delivered: true,
            deliveryError: undefined,
            deliveryState: { status: "delivered" },
            diagnostics: {
              entries: expect.arrayContaining([
                expect.objectContaining({
                  source: "delivery",
                  severity: "warn",
                  message: expect.stringContaining("queue acknowledgment unavailable"),
                }),
              ]),
            },
          });
        }
      } finally {
        ack.mockRestore();
      }
    }, "isolated"),
);
