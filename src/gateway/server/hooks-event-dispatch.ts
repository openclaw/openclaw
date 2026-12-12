import type {
  SessionEventOutcome,
  SessionEventReceipt,
} from "../../auto-reply/reply/session-event-contract.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
  type SessionEventTarget,
} from "../../auto-reply/reply/session-event-handoff.js";
import { getRuntimeConfig } from "../../config/io.js";
import { canonicalizeMainSessionAlias, resolveAgentMainSessionKey } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { DeferredHookWake } from "../../cron/wake-contract.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withSystemEventOwner } from "../../infra/system-event-ownership.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  isSystemEventTurnOwned,
  peekSystemEventEntries,
} from "../../infra/system-events.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { toAgentStoreSessionKey } from "../../routing/session-key.js";
import { captureSessionMutationRouting } from "../session-sharing-routing.js";
import { HookWakeUnavailableError } from "./hooks-request-handler-response.js";

export type HookEventTarget = {
  eventSessionKey: string;
  agentId: string;
  expectedTarget?: SessionEventTarget;
};

export function resolveHookEventTarget(params: {
  cfg: OpenClawConfig;
  resolvedAgentId: string;
  sessionKey?: string;
}): HookEventTarget {
  if (params.cfg.session?.scope === "global") {
    // Each agent owns a literal `global` row in its store. Target the agent,
    // but never force an agent-qualified session key that the runner ignores.
    return {
      eventSessionKey: "global",
      agentId: params.resolvedAgentId,
    };
  }
  const eventSessionKey = params.sessionKey
    ? canonicalizeMainSessionAlias({
        cfg: params.cfg,
        agentId: params.resolvedAgentId,
        sessionKey: toAgentStoreSessionKey({
          agentId: params.resolvedAgentId,
          requestKey: params.sessionKey,
          mainKey: params.cfg.session?.mainKey,
        }),
      })
    : resolveAgentMainSessionKey({ cfg: params.cfg, agentId: params.resolvedAgentId });
  return {
    eventSessionKey,
    agentId: params.resolvedAgentId,
  };
}

export async function deferHookEvent(
  deferHookWake: DeferredHookWake | undefined,
  request: Parameters<DeferredHookWake>[0],
) {
  if (!deferHookWake) {
    throw new HookWakeUnavailableError(
      "Scheduled Hook wake admission is unavailable; restart the Gateway",
    );
  }
  const result = await deferHookWake(request);
  if (!result.ok) {
    throw new HookWakeUnavailableError(
      result.reason ?? "No scheduled target can receive this Hook notice",
    );
  }
  return { eventOutcome: result.eventOutcome };
}

/** Owns capture, queue custody, and acceptance for immediate or deferred hook wakes. */
export function createHookWakeDispatcher(
  reportFailure: (outcome: SessionEventOutcome) => void,
  deferHookWake?: DeferredHookWake,
  /**
   * The HTTP request has no Gateway scope. Queue the wake inside this Gateway's, so
   * chat.abort and sessions.abort select its turn like any other turn in the chat.
   */
  runInGatewayScope: <T>(run: () => T) => T = (run) => run(),
) {
  const pendingReceipts = new Map<string, SessionEventReceipt>();
  const defaultWakes = new KeyedAsyncQueue();
  const dispatch = async (
    value: { text: string; mode: "now" | "next-heartbeat"; sessionKey?: string },
    agentId: string,
    isHooksConfigCurrent?: () => boolean,
  ) => {
    const cfg = getRuntimeConfig();
    const target = resolveHookEventTarget({
      cfg,
      resolvedAgentId: agentId,
      sessionKey: value.sessionKey,
    });
    const changedConfig = new Error("Hook configuration changed during wake admission");
    // The HTTP guard publishes its refusal; do not invoke it twice after revocation.
    let configChanged = false;
    const assertAcceptanceCurrent = () => {
      if (configChanged || isHooksConfigCurrent?.() === false) {
        configChanged = true;
        throw changedConfig;
      }
    };
    let expectedTarget: SessionEventTarget;
    try {
      assertAcceptanceCurrent();
      expectedTarget = await captureSessionEventTargetForHost(
        target.agentId,
        target.eventSessionKey,
        { assertCaptureCurrent: assertAcceptanceCurrent },
      );
      assertAcceptanceCurrent();
      if (value.mode === "next-heartbeat") {
        const defaultMain = !value.sessionKey && !expectedTarget.sessionId;
        if (defaultMain) {
          expectedTarget.capturedEmptyDefaultMain = true;
        }
        const assertRoute = defaultMain
          ? captureSessionMutationRouting(cfg, () => changedConfig, [
              { agentId: target.agentId, sessionKey: target.eventSessionKey },
            ])
          : undefined;
        const result = await deferHookEvent(deferHookWake, {
          hookAction: "wake",
          text: value.text,
          agentId: target.agentId,
          expectedTarget,
          createIfMissing: true,
          commitGuard: () => {
            assertAcceptanceCurrent();
            assertRoute?.(getRuntimeConfig());
          },
        });
        return configChanged ? null : result;
      }
    } catch (error) {
      if (configChanged) {
        return null;
      }
      throw new HookWakeUnavailableError(formatErrorMessage(error));
    }
    const eventOptions = withSystemEventOwner(
      { sessionKey: target.eventSessionKey, deliveryContext: expectedTarget.deliveryContext },
      target.agentId,
    );
    let occurrence = enqueueRequiredSystemEventEntry(value.text, eventOptions);
    const eventOutcome = occurrence ? "queued" : "coalesced";
    let receipt: SessionEventReceipt | undefined;
    if (!occurrence) {
      const coalesced = peekSystemEventEntries(eventOptions.sessionKey).at(-1);
      if (
        !coalesced ||
        coalesced.text !== value.text.trim() ||
        coalesced.contextKey != null ||
        channelRouteDedupeKey(coalesced.deliveryContext) !==
          channelRouteDedupeKey(eventOptions.deliveryContext)
      ) {
        throw new HookWakeUnavailableError("Hook wake has no pending occurrence to accept");
      }
      if (isSystemEventTurnOwned(eventOptions.sessionKey, coalesced)) {
        receipt = coalesced.id ? pendingReceipts.get(coalesced.id) : undefined;
        if (!receipt) {
          throw new HookWakeUnavailableError("Hook wake acceptance is owned by another dispatcher");
        }
      }
      // A deferred notice still needs its ordinary turn when a later caller asks for now.
      occurrence = coalesced;
    }
    let ownsReceipt = false;
    try {
      if (!receipt) {
        const submitted = runInGatewayScope(() =>
          enqueueSessionEventForHost(value.text, {
            agentId: target.agentId,
            sessionKey: target.eventSessionKey,
            source: "hook",
            occurrences: [occurrence],
            ...(eventOutcome === "coalesced"
              ? { preserveOccurrenceOnRejection: true as const }
              : {}),
            expectedTarget,
            createIfMissing: true,
            assertAcceptanceCurrent,
          }),
        );
        receipt = submitted;
        ownsReceipt = true;
        pendingReceipts.set(submitted.id, submitted);
        void submitted.settled.then((outcome) => {
          if (pendingReceipts.get(submitted.id) === submitted) {
            pendingReceipts.delete(submitted.id);
          }
          if (outcome.status !== "completed") {
            reportFailure(outcome);
          }
        });
      }
      const accepted = await receipt.accepted;
      if (!accepted.ok) {
        assertAcceptanceCurrent();
        throw new HookWakeUnavailableError(accepted.error);
      }
      assertAcceptanceCurrent();
    } catch (error) {
      if (ownsReceipt) {
        receipt?.cancel();
      }
      if (eventOutcome === "queued") {
        consumeSelectedSystemEventEntries(eventOptions.sessionKey, [occurrence]);
      }
      if (error === changedConfig) {
        return null;
      }
      throw error;
    }
    return { eventOutcome } as const;
  };
  return (...args: Parameters<typeof dispatch>) => {
    const [value, agentId] = args;
    return value.mode === "next-heartbeat" && !value.sessionKey
      ? defaultWakes.enqueue(agentId, () => dispatch(...args))
      : dispatch(...args);
  };
}
