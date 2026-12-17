import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { QaBusOutboundMessageInput } from "openclaw/plugin-sdk/qa-channel-protocol";
import type { QaProviderMode } from "./providers/shared/types.js";
import type { OnServerPost } from "./storage-original-http.js";

export type StorageReplyPlan = {
  onOriginalPost?: OnServerPost;
  scenarioId: "control-ui-btrfs-metadata-return";
  providerMode: QaProviderMode;
  invocationId: string;
  actionNonce: string;
  holdMs?: number;
};

type Acceptance = Readonly<{
  invocationId: string;
  epoch: string;
  cursor: number;
  accountId: string;
  destination: string;
  direction: "outbound";
  actionNonce: string;
  messageId: string;
  observedAtMs: number;
}>;

type StopReason = "aborted" | "deadline" | "teardown" | "reset" | "duplicate";
type Decision =
  | Readonly<{ kind: "released"; activationRef: string }>
  | Readonly<{ kind: "unqualified"; reason: StopReason }>;
type Activation = {
  kind: "activation-stop-filler";
  invocationId: string;
  actionNonce: string;
  ref: string;
};

export function createStorageReplyHold(plan: StorageReplyPlan) {
  const { invocationId, actionNonce, holdMs = 10_000 } = plan;
  if (
    plan.scenarioId !== "control-ui-btrfs-metadata-return" ||
    plan.providerMode !== "mock-openai"
  ) {
    throw new Error("Storage reply fixture requires the mock-openai storage-return scenario");
  }
  if (
    ![invocationId, actionNonce].every(
      (v) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,96}$/u.test(v),
    )
  ) {
    throw new Error("Expected bounded synthetic invocation and nonce");
  }
  if (!Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > 15_000) {
    throw new Error("Expected a storage reply hold of 1..15000 ms");
  }
  const epoch = randomUUID();
  const destination = `channel:qa-storage-${invocationId}`;
  const accepted = Promise.withResolvers<Acceptance | undefined>();
  let receipt: Acceptance | undefined;
  let decision: Decision | undefined;
  let finish: ((result: Decision) => void) | undefined;
  let end = 0;
  const stop = (reason: StopReason) => {
    if (!decision) {
      decision = Object.freeze({ kind: "unqualified", reason });
      accepted.resolve(undefined);
      finish?.(decision);
    }
  };
  return {
    onOriginalPost: plan.onOriginalPost,
    controller: {
      destination,
      accepted: accepted.promise,
      observation: () => ({ acceptance: receipt, decision }),
      abort: () => stop("aborted"),
      release(observation: Acceptance, signal: Activation): boolean {
        if (
          !finish ||
          observation !== receipt ||
          signal.kind !== "activation-stop-filler" ||
          signal.invocationId !== invocationId ||
          signal.actionNonce !== actionNonce ||
          !signal.ref.trim()
        ) {
          return false;
        }
        if (performance.now() >= end) {
          stop("deadline");
          return false;
        }
        decision = Object.freeze({ kind: "released", activationRef: signal.ref });
        finish(decision);
        return true;
      },
    },
    matches(input: QaBusOutboundMessageInput) {
      return (
        input.accountId === "default" &&
        input.to === destination &&
        input.text === actionNonce &&
        !input.threadId &&
        !input.isError &&
        !input.attachments?.length &&
        !input.toolCalls?.length
      );
    },
    hold(messageId: string, cursor: number, response: ServerResponse): Promise<Decision> {
      if (receipt || decision) {
        stop("duplicate");
        return Promise.resolve({
          kind: "unqualified",
          reason: decision?.kind === "unqualified" ? decision.reason : "duplicate",
        });
      }
      const observedAtMs = performance.now();
      receipt = Object.freeze({
        invocationId,
        epoch,
        cursor,
        accountId: "default",
        destination,
        direction: "outbound",
        actionNonce,
        messageId,
        observedAtMs,
      });
      end = observedAtMs + holdMs;
      const pending = new Promise<Decision>((resolve) => {
        const onClose = () => stop("aborted");
        const timer = setTimeout(() => stop("deadline"), holdMs);
        finish = (result) => {
          clearTimeout(timer);
          response.off("close", onClose);
          finish = undefined;
          resolve(result);
        };
        response.once("close", onClose);
      });
      accepted.resolve(receipt);
      if (response.destroyed) {
        stop("aborted");
      }
      return pending;
    },
    stop,
  };
}

export type StorageReplyHold = ReturnType<typeof createStorageReplyHold>;
