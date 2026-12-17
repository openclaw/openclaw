import type {
  WorkerTurnSteerReceiptParams,
  WorkerTurnSteerReceiptState,
} from "../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import { materializeSteeringRuntimeContext } from "../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import {
  projectRuntimeContextFragments,
  type RuntimeContextFragment,
} from "../agents/internal-runtime-context.js";
import { continuesWithQueuedInput } from "../agents/sessions/agent-session-prompting.js";
import type { AgentSession } from "../agents/sessions/agent-session.js";
import { getSteeringMessageIdentity } from "../agents/sessions/steering-message-identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { WorkerTurnSteeringFrame } from "./worker-connection-frames.js";

const log = createSubsystemLogger("worker/steering");

type WorkerTurnSteeringInput =
  | {
      kind: "steer";
      steerIdentity: string;
      text: string;
      runtimeContext?: RuntimeContextFragment[];
      steeringTiming?: "after-tool";
    }
  | { kind: "now"; steerIdentity: string }
  | { kind: "withdraw"; steerIdentity: string };

/** Gateway steering for this run; its committed user row carries the identity as receipt. */
export type WorkerTurnSteeringSource = {
  subscribe(listener: (input: WorkerTurnSteeringInput) => void): () => void;
  /** Present when the Gateway accepts per-input receipts. */
  receipt?: (steerIdentity: string, state: WorkerTurnSteerReceiptState) => void;
};

/**
 * One run's steering frames, already bound to this connection's admitted run. Input that
 * arrives before the prompt opens is held for it; input that arrives after the prompt
 * closes, or is still held at the terminal, is refused or reported withdrawn, so the
 * Gateway never waits on input this run will not queue.
 */
export function createWorkerTurnSteeringSource(params: {
  runId: string;
  runEpoch: number;
  onFrame: (listener: (frame: WorkerTurnSteeringFrame) => void) => () => void;
  sendReceipt?: (receipt: WorkerTurnSteerReceiptParams) => void;
}): WorkerTurnSteeringSource & { end(): void } {
  const { runId, runEpoch, sendReceipt } = params;
  let phase: "pending" | "open" | "closed" | "ended" = "pending";
  let listener: ((input: WorkerTurnSteeringInput) => void) | undefined;
  const held: Extract<WorkerTurnSteeringInput, { kind: "steer" }>[] = [];
  const withdrawnHeld = new Set<string>();
  const receipt = sendReceipt
    ? (steerIdentity: string, state: WorkerTurnSteerReceiptState) => {
        if (phase !== "ended") {
          sendReceipt({ runEpoch, runId, steerIdentity, state });
        }
      }
    : undefined;
  const release = params.onFrame(({ event, payload }) => {
    if (phase === "ended") {
      return;
    }
    if (event === "worker.turn.steer.now") {
      listener?.({ kind: "now", steerIdentity: payload.steerIdentity });
      return;
    }
    const input: WorkerTurnSteeringInput =
      event === "worker.turn.steer.withdraw"
        ? { kind: "withdraw", steerIdentity: payload.steerIdentity }
        : {
            kind: "steer",
            steerIdentity: payload.steerIdentity,
            text: "text" in payload ? payload.text : "",
            ...("steeringTiming" in payload ? { steeringTiming: payload.steeringTiming } : {}),
            ...("runtimeContext" in payload && payload.runtimeContext
              ? { runtimeContext: payload.runtimeContext }
              : {}),
          };
    if (phase === "open") {
      listener?.(input);
    } else if (phase === "pending") {
      if (withdrawnHeld.has(input.steerIdentity)) {
        return;
      }
      if (input.kind === "steer") {
        held.push(input);
        return;
      }
      const remaining = held.filter((steer) => steer.steerIdentity !== input.steerIdentity);
      if (remaining.length === held.length) {
        receipt?.(input.steerIdentity, "not_withdrawn");
        return;
      }
      held.splice(0, held.length, ...remaining);
      withdrawnHeld.add(input.steerIdentity);
      receipt?.(input.steerIdentity, "withdrawn");
    } else {
      // Every input this run queued was consumed or already reported withdrawn.
      receipt?.(input.steerIdentity, input.kind === "steer" ? "refused" : "not_withdrawn");
    }
  });
  return {
    ...(receipt ? { receipt } : {}),
    subscribe(next) {
      if (phase !== "pending") {
        throw new Error("worker steering opens once per run");
      }
      phase = "open";
      listener = next;
      for (const input of held.splice(0)) {
        next(input);
      }
      return () => {
        if (phase === "open") {
          phase = "closed";
          listener = undefined;
        }
      };
    },
    end() {
      const refused = new Set<string>();
      for (const input of held.splice(0)) {
        if (!refused.has(input.steerIdentity)) {
          refused.add(input.steerIdentity);
          receipt?.(input.steerIdentity, "refused");
        }
      }
      phase = "ended";
      listener = undefined;
      release();
    },
  };
}

/**
 * Runs one prompt with Gateway steering open. Input received before it opens is
 * delivered on open; input received after it closes is never queued. A steer is
 * consumed only through its committed row; the rest never reach the model.
 */
export async function runSteerableWorkerPrompt(
  session: Pick<AgentSession, "agent" | "steer">,
  steering: WorkerTurnSteeringSource | undefined,
  prompt: () => Promise<void>,
): Promise<void> {
  let steeringOpen = true;
  const receipt = steering?.receipt;
  const seen = new Set<string>();
  // Queue state of each input this run admitted; the model may already have taken a queued one.
  const states = new Map<string, "admitting" | "queued">();
  const withdrawRequested = new Set<string>();
  const isQueued = (steerIdentity: string) => (message: unknown) =>
    getSteeringMessageIdentity(message) === steerIdentity;
  const withdraw = (steerIdentity: string) => {
    const state = states.get(steerIdentity);
    if (state === "admitting") {
      // Admission then refuses it and reports the withdrawal.
      withdrawRequested.add(steerIdentity);
    } else if (state === "queued" && session.agent.cancelSteeringMessage(isQueued(steerIdentity))) {
      states.delete(steerIdentity);
      receipt?.(steerIdentity, "withdrawn");
    } else {
      receipt?.(steerIdentity, "not_withdrawn");
    }
  };
  const stopSteering = steering?.subscribe((input) => {
    if (input.kind === "now") {
      session.agent.promoteSteeringMessage(isQueued(input.steerIdentity));
      return;
    }
    if (input.kind === "withdraw") {
      withdraw(input.steerIdentity);
      return;
    }
    const { steerIdentity, text, runtimeContext } = input;
    if (seen.has(steerIdentity)) {
      return;
    }
    seen.add(steerIdentity);
    if (!steeringOpen) {
      receipt?.(steerIdentity, "refused");
      return;
    }
    states.set(steerIdentity, "admitting");
    // The worker always applies the all-input mode every Gateway steering caller requests.
    session.agent.steeringMode = "all";
    const context = runtimeContext?.length
      ? { text: projectRuntimeContextFragments(runtimeContext), fragments: runtimeContext }
      : undefined;
    void session
      .steer(
        text,
        undefined,
        undefined,
        undefined,
        undefined,
        steerIdentity,
        () => steeringOpen && !withdrawRequested.has(steerIdentity),
        context,
        undefined,
        () => {
          states.set(steerIdentity, "queued");
          receipt?.(steerIdentity, "queued");
        },
        input.steeringTiming,
      )
      .catch((error: unknown) => {
        // Queued then unconfirmed: its committed row or the terminal decides the outcome.
        if (states.get(steerIdentity) === "admitting") {
          states.delete(steerIdentity);
          receipt?.(steerIdentity, withdrawRequested.has(steerIdentity) ? "withdrawn" : "refused");
        }
        log.debug("worker steering input was not queued", {
          error: error instanceof Error ? error.name : typeof error,
        });
      });
  });
  // A steer's runtime context reaches the model just before its user turn, as on the local boundary.
  const previousTransform = session.agent.transformContext;
  if (steering) {
    session.agent.transformContext = async (messages, signal) =>
      materializeSteeringRuntimeContext(
        previousTransform ? await previousTransform(messages, signal) : messages,
      );
  }
  // The local session's post-run selection, applied to this run's last request.
  const canContinue = () => {
    const last = session.agent.state.messages.at(-1);
    return continuesWithQueuedInput(last?.role === "assistant" ? last : undefined, session.agent);
  };
  try {
    await prompt();
    while (canContinue()) {
      await session.agent.continue();
    }
    // Close in the same tick as the final check so later input is refused, not stranded.
    steeringOpen = false;
  } finally {
    steeringOpen = false;
    stopSteering?.();
    if (steering) {
      session.agent.transformContext = previousTransform;
    }
    const isSteered = (message: unknown) => {
      const identity = getSteeringMessageIdentity(message);
      return identity !== undefined && seen.has(identity);
    };
    // Report each input removed unused so a stopped run proves what it never took.
    for (
      let removed = session.agent.cancelSteeringMessage(isSteered);
      removed;
      removed = session.agent.cancelSteeringMessage(isSteered)
    ) {
      const identity = getSteeringMessageIdentity(removed);
      if (identity) {
        states.delete(identity);
        receipt?.(identity, "withdrawn");
      }
    }
  }
}
