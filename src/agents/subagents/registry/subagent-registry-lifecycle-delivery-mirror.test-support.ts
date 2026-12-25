import { expect, it, type Mock, vi } from "vitest";
import type { CallGatewayOptions } from "../../../gateway/call.js";
import {
  buildAnnounceIdFromChildRun,
  buildAnnounceIdempotencyKey,
} from "../../announce-idempotency.js";
import { resolveSubagentDeliveryStatus } from "./subagent-delivery-state.js";
import { makeSubagentCompletion } from "./subagent-registry-lifecycle-completion.test-support.js";
import {
  createRunEntry as createLifecycleRunEntry,
  readLifecycleRun,
  type LifecycleTestDrivers,
} from "./subagent-registry-lifecycle-controller.test-support.js";
import type { SubagentLifecycleOptions } from "./subagent-registry-lifecycle.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function buildExpectedAnnounceIdempotencyKey(entry: SubagentRunRecord): string {
  const { childSessionKey, runId } = entry;
  return buildAnnounceIdempotencyKey(
    buildAnnounceIdFromChildRun({ childSessionKey, childRunId: runId }),
  );
}

export function registerDeliveryMirrorCases({
  createLifecycleController,
  callGateway,
}: Omit<LifecycleTestDrivers, "createRunEntry"> & {
  callGateway: Mock<(opts: CallGatewayOptions) => Promise<unknown>>;
}) {
  const failure = "completion agent did not produce a visible reply";
  it.each(["current", "message tool", "child run", "stale", "sibling"])(
    "credits only current-run requester delivery mirrors (%s)",
    async (source) => {
      const entry = createLifecycleRunEntry({
        endedAt: 4_000,
        expectsCompletionMessage: true,
        retainAttachmentsOnKeep: true,
        requesterSessionKey: "global",
        requesterAgentId: "ops",
      });
      const text = "long completion reply ".repeat(500);
      const mirrored =
        source === "sibling"
          ? { ...entry, childSessionKey: "agent:main:subagent:sibling", runId: "run-sibling" }
          : entry;
      const idempotencyKey =
        source === "child run"
          ? `${entry.runId}:message-tool:1`
          : `${buildExpectedAnnounceIdempotencyKey(mirrored)}:${source === "message tool" ? "message-tool:" : ""}internal-source-reply:0`;
      callGateway.mockImplementationOnce(async (request) => {
        expect(request.params).toMatchObject({ sessionKey: "global", agentId: "ops" });
        return {
          messages: [
            {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              content: text,
              timestamp: source === "stale" ? 1_999 : 12_345,
              idempotencyKey,
            },
          ],
        };
      });

      const join = observeRootWork();
      await createLifecycleController({
        entry,
        captureSubagentCompletionReply: vi.fn(async () => text),
        runSubagentAnnounceFlow: vi.fn<SubagentLifecycleOptions["runSubagentAnnounceFlow"]>(
          async ({ onDeliveryResult }) => {
            await onDeliveryResult?.({ delivered: false, path: "direct", error: failure });
            return "undelivered";
          },
        ),
      }).completeSubagentRun(
        makeSubagentCompletion(entry, {
          triggerCleanup: true,
          terminalReply: { disposition: "visible", text },
        }),
      );
      const delivered = source !== "stale" && source !== "sibling";
      await join();
      expect(readLifecycleRun(entry).cleanupCompletedAt).toBeTypeOf("number");
      expect(callGateway.mock.calls[0]?.[0]).toMatchObject({
        method: "chat.history",
        params: { sessionKey: "global", agentId: "ops", maxChars: 128 * 1024 },
      });
      expect(readLifecycleRun(entry).delivery).toMatchObject({
        status: "delivered",
        deliveredAt: delivered ? 12_345 : expect.any(Number),
        announcedAt: delivered ? 12_345 : expect.any(Number),
        lastError: undefined,
      });
    },
  );

  it.each([
    ["the parent's final send", "parent-turn", undefined, "delivered"],
    ["the parent's marked final send", "parent-turn", { final: true }, "delivered"],
    ["an interim send", "parent-turn", { final: false }, "consumed_privately"],
    ["another turn's send", "other-turn", { final: true }, "consumed_privately"],
    ["unreadable history", undefined, undefined, "consumed_privately"],
  ] as const)(
    "labels a restored consumed private result from %s",
    async (_name, sender, marker, label) => {
      const entry = createLifecycleRunEntry({
        endedAt: Date.now(),
        outcome: { status: "ok" },
        completionTarget: "parent",
        expectsCompletionMessage: true,
        completion: { required: true, resultText: "private result" },
        delivery: {
          status: "pending",
          requesterDelivery: { state: "consumed", runId: "parent-turn", at: Date.now() },
        },
      });
      callGateway.mockImplementationOnce(async (request) => {
        expect(request.method).toBe("chat.history");
        if (!sender) {
          throw new Error("history unavailable");
        }
        return {
          messages: [
            {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              content: "the parent's own words",
              timestamp: Date.now(),
              idempotencyKey: `${sender}:message-tool:fingerprint:call-1`,
              ...(marker
                ? { openclawDeliveryMirror: { kind: "message-tool-source-reply", ...marker } }
                : {}),
            },
          ],
        };
      });
      const runSubagentAnnounceFlow = vi.fn<SubagentLifecycleOptions["runSubagentAnnounceFlow"]>(
        async () => "delivered",
      );
      const join = observeRootWork();
      const controller = createLifecycleController({
        entry,
        runSubagentAnnounceFlow,
        maybeWakeRequesterAfterAllChildrenSettled: async () => false,
      });
      expect(controller.startSubagentAnnounceCleanupFlow(entry)).toBe(true);
      await join();
      expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
      expect(callGateway).toHaveBeenCalledOnce();
      expect(resolveSubagentDeliveryStatus(readLifecycleRun(entry))).toBe(label);
    },
  );
}
