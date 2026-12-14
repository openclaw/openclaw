import { readAgentConfigEntry } from "../../agents/agent-scope-config.js";
import { isSubagentEnvelopeSession } from "../../agents/subagents/spawn/subagent-capabilities.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { readExecRequestOwners } from "../../infra/exec-request-context.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { consumeSelectedSystemEventEntries } from "../../infra/system-events.js";
import { logWarn } from "../../logger.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import {
  getSharedGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { fold, type Owed } from "../../sessions/owed.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { postSessionNotice } from "../../sessions/session-notice.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import {
  claimSessionEventOccurrenceInput,
  prepareSessionEventInput,
} from "./session-event-context.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventReceipt,
} from "./session-event-contract.js";
import {
  combineSessionEventTargetsForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import { getSessionEventRuntimeConfig } from "./session-event-target.js";

type HeldOccurrence = ReturnType<typeof claimSessionEventOccurrenceInput> & {
  options: SessionEventOptions & {
    expectedTarget: NonNullable<SessionEventOptions["expectedTarget"]>;
  };
  queueKey: string;
  retired: boolean;
  releaseAuthority?: () => void;
  settled: Deferred<SessionEventOutcome>;
  accepted: Deferred<Awaited<SessionEventReceipt["accepted"]>>;
  batch?: { receipt: SessionEventReceipt; size: number; cancelled: Set<HeldOccurrence> };
};

const lanes = new Map<string, HeldOccurrence[]>();

const BATCH_SETTLE_MS = 1_000;

const BATCH_MAX_CHARS = 8_000;

const DEFAULT_MAX_TURNS_PER_MESSAGE = 20;

const budgets = new Map<string, { since?: number; turns: number; noticed?: true }>();

export function enqueueBatchedSessionEventForHost(
  text: string,
  options: SessionEventOptions,
): SessionEventReceipt {
  const target = options.expectedTarget;
  if (!target || options.occurrences || isCronRunSessionKey(options.sessionKey)) {
    return enqueueSessionEventForHost(text, options);
  }
  const key = JSON.stringify([options.agentId, options.sessionKey]);
  const held = lanes.get(key) ?? [];
  if (!lanes.has(key)) {
    lanes.set(key, held);
    const flushed = new Promise<void>((resolve) => {
      setTimeout(resolve, BATCH_SETTLE_MS);
    }).then(() => flush(key, held));
    void runWithGatewayDetachedWorkContinuation(() => flushed, "session:event").catch(() => {});
  }
  options.assertCurrent?.();
  target.assertCurrent?.();
  const { agentId, sessionKey, operatorAuthority } = prepareSessionEventInput(text, options);
  const ref: { member?: HeldOccurrence } = {};
  const claim = claimSessionEventOccurrenceInput({
    text,
    options,
    sessionKey,
    agentId,
    route: structuredClone(options.deliveryContext ?? target.deliveryContext),
    execRequestOwners: readExecRequestOwners(options),
    cancel: () => ref.member && retire(key, ref.member),
  });
  const member: HeldOccurrence = {
    ...claim,
    options: { ...options, expectedTarget: target },
    queueKey: resolveSystemEventQueueKey(sessionKey, agentId),
    retired: false,
    settled: createDeferredCore(),
    accepted: createDeferredCore(),
  };
  try {
    member.releaseAuthority = operatorAuthority?.retain?.();
  } catch (error) {
    claim.ownership.cancel();
    throw error;
  }
  ref.member = member;
  held.push(member);
  return {
    id: claim.occurrenceId,
    cancel: () => {
      const batch = member.batch;
      if (!batch) {
        return !member.retired && claim.ownership.cancel();
      }
      batch.cancelled.add(member);
      return batch.cancelled.size === batch.size && batch.receipt.cancel();
    },
    settled: member.settled.promise,
    accepted: member.accepted.promise,
  };
}

function retire(key: string, member: HeldOccurrence) {
  if (member.retired || member.batch) {
    return;
  }
  member.retired = true;
  const held = lanes.get(key) ?? [];
  if (held.includes(member)) {
    held.splice(held.indexOf(member), 1);
  }
  member.releaseAuthority?.();
  member.accepted.resolve({ ok: false, error: "Session event was cancelled before acceptance" });
  member.settled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
}

function track(key: string, held: HeldOccurrence[], receipt: SessionEventReceipt) {
  lanes.set(key, held);
  const next = () => {
    if (held.length === 0) {
      lanes.delete(key);
      return;
    }
    setTimeout(() => void flush(key, held), BATCH_SETTLE_MS).unref?.();
  };
  void receipt.settled.then(next, next);
}

function sameBatch(first: HeldOccurrence, member: HeldOccurrence): boolean {
  const owners = new Set(readExecRequestOwners(first.options));
  const memberOwners = readExecRequestOwners(member.options) ?? [];
  return (
    first.options.sourceRunId === member.options.sourceRunId &&
    first.options.execResultStored === member.options.execResultStored &&
    owners.size === new Set(memberOwners).size &&
    memberOwners.every((owner) => owners.has(owner)) &&
    channelRouteDedupeKey(first.options.deliveryContext) ===
      channelRouteDedupeKey(member.options.deliveryContext)
  );
}

async function flush(key: string, held: HeldOccurrence[]): Promise<void> {
  const first = held[0];
  if (!first) {
    lanes.delete(key);
    return;
  }
  const { agentId, sessionKey, expectedTarget } = first.options;
  await readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey,
    storePath: expectedTarget.storePath,
  })
    .then((entry) => {
      const since = entry?.lastInteractionAt;
      let budget = budgets.get(key);
      if (!budget || budget.since !== since) {
        budget = { since, turns: 0 };
        budgets.set(key, budget);
      }
      const cfg = getRuntimeConfigSnapshot();
      const limit =
        (cfg && readAgentConfigEntry(cfg, agentId)?.tools?.exec?.maxCompletionTurnsPerMessage) ??
        cfg?.tools?.exec?.maxCompletionTurnsPerMessage ??
        DEFAULT_MAX_TURNS_PER_MESSAGE;
      if (limit === 0 || budget.turns < limit || isSubagentEnvelopeSession(sessionKey, { entry })) {
        return startGroup(key, held);
      }
      const pauseMessage = `Paused automatic follow-ups: ${budget.turns} turns started from background command results since your last message. Send a message to continue; process log keeps each command's output.`;
      const group = held.splice(0);
      for (const member of group) {
        member.ownership.release();
      }
      refuseSharedTurn(
        key,
        held,
        group,
        group.map((member) => member.occurrence),
        pauseMessage,
      );
      const { storePath } = expectedTarget;
      if (!budget.noticed && entry?.sessionId && storePath) {
        budget.noticed = true;
        void runInDetachedAsyncContext(() =>
          postSessionNotice({
            config: getSessionEventRuntimeConfig(),
            pluginId: "exec",
            generation: {
              agentId,
              sessionKey,
              storePath,
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision ?? null,
            },
            notice: {
              type: "system-notice",
              text: pauseMessage,
              data: {},
            },
            idempotencyKey: `exec-wake-budget:${entry.sessionId}:${since ?? 0}`,
            deliver: {},
          }),
        ).then(
          (result) =>
            result.status === "posted" ||
            logWarn(`exec: wake pause notice ${JSON.stringify(result)}`),
          (error: unknown) => logWarn(`exec: wake pause notice failed: ${String(error)}`),
        );
      }
    })
    .catch(() => startGroup(key, held));
}

function startGroup(key: string, held: HeldOccurrence[]) {
  const first = held[0];
  if (!first) {
    lanes.delete(key);
    return;
  }
  const group = [first];
  let target = first.options.expectedTarget;
  let chars = first.occurrence.text.length;
  for (const member of held.slice(1)) {
    chars += 1 + member.occurrence.text.length;
    if (chars > BATCH_MAX_CHARS || !sameBatch(first, member)) {
      break;
    }
    try {
      target = combineSessionEventTargetsForHost(
        [...group, member].map((item) => item.options.expectedTarget),
      );
    } catch {
      break;
    }
    group.push(member);
  }
  held.splice(0, group.length);
  const occurrences = group.map((member) => member.occurrence);
  const text = occurrences.map((event) => event.text).join("\n");
  const storedResults = group.flatMap(({ options }): Owed[] =>
    options.execResultStored && options.sourceTurnId && options.expectedTarget.storePath
      ? [
          {
            id: options.sourceTurnId,
            to: chatRef({ ...options, storePath: options.expectedTarget.storePath }),
            kind: "exec",
            text,
          },
        ]
      : [],
  );
  const [head, ...others] = storedResults;
  if (head && others.length > 0) {
    void fold(head, others).then(
      () => startSharedTurn(key, held, group, target, occurrences, text),
      (error: unknown) => {
        for (const member of group) {
          member.ownership.release();
        }
        refuseSharedTurn(key, held, group, occurrences, error);
      },
    );
    return;
  }
  startSharedTurn(key, held, group, target, occurrences, text);
}

function refuseSharedTurn(
  key: string,
  held: HeldOccurrence[],
  group: HeldOccurrence[],
  occurrences: HeldOccurrence["occurrence"][],
  error: unknown,
) {
  consumeSelectedSystemEventEntries(group[0]!.queueKey, occurrences);
  for (const member of group) {
    member.retired = true;
    member.releaseAuthority?.();
    member.accepted.resolve({ ok: false, error: String(error) });
    member.settled.resolve({
      status: "failed",
      executionStarted: false,
      delivered: false,
      error: String(error),
    });
  }
  startGroup(key, held);
}

function startSharedTurn(
  key: string,
  held: HeldOccurrence[],
  group: HeldOccurrence[],
  target: HeldOccurrence["options"]["expectedTarget"],
  occurrences: HeldOccurrence["occurrence"][],
  text: string,
) {
  const first = group[0]!;
  for (const member of group) {
    member.ownership.release();
  }
  let receipt: SessionEventReceipt;
  try {
    const resolveGatewayContext = getSharedGatewayContextResolver(
      group.map((member) => member.options.expectedTarget),
    );
    receipt = withPluginRuntimeGatewayContextResolver(
      resolveGatewayContext,
      () =>
        enqueueSessionEventForHost(text, { ...first.options, expectedTarget: target, occurrences }),
      { inheritRequestScope: false },
    );
  } catch (error) {
    refuseSharedTurn(key, held, group, occurrences, error);
    return;
  }
  const batch = { receipt, size: group.length, cancelled: new Set<HeldOccurrence>() };
  for (const member of group) {
    member.batch = batch;
    member.releaseAuthority?.();
    member.accepted.resolve(receipt.accepted);
    member.settled.resolve(receipt.settled);
  }
  void receipt.settled.then((outcome) => {
    const budget = budgets.get(key);
    if (outcome.executionStarted && budget) {
      budget.turns += 1;
    }
  });
  track(key, held, receipt);
}
