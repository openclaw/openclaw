import { formatErrorMessage } from "../../infra/errors.js";
import {
  buildInboundReplyPayloadSendingBeforeDeliver,
  buildProjectedInboundMessageSendingBeforeDeliver,
} from "../../infra/outbound/deliver-hooks.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { defaultRuntime } from "../../runtime.js";
import { readConsumedSteeringInputState } from "../../sessions/reply-operation-steered-input.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import { getReplyPayloadMetadata, type ReplyPayload } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import { normalizeReplyPayload } from "./normalize-reply.js";
import type { InternalFollowupRun } from "./queue/types.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import { composeReplyDispatchBeforeDeliver } from "./reply-dispatch-before-deliver.js";

type Completion = Exclude<QueuedFollowupReplyBatch["completion"], { kind: "progress" }>;
type Source = {
  delivery: Extract<InternalFollowupRun["queuedFollowupReplyDisposition"], { kind: "deliver" }>;
  run: InternalFollowupRun;
  context: TemplateContext;
  inputId?: string;
  release?: () => void;
  payloads: ReplyPayload[];
  delivered: Deferred<boolean>;
};
const steeredReplyCompletion = Symbol.for("openclaw.steeredReplyCompletion");
type Owner = ReplyOperation & {
  [steeredReplyCompletion]?: {
    runId: string;
    route: DeliveryContext;
    sources: Source[];
    completion?: Completion;
    retained: boolean;
    retainContinuation?: () => void;
  };
};

async function waitForSteeredDeliveries<T>(deliveries: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(deliveries);
  return results.map((result) => {
    if (result.status === "rejected") {
      throw result.reason;
    }
    return result.value;
  });
}

function read(operation: ReplyOperation | undefined) {
  const owner: Owner | undefined = operation;
  return owner?.[steeredReplyCompletion];
}

function sourceRoute(run: InternalFollowupRun) {
  return {
    channel: run.originatingChannel,
    to: run.originatingDeliveryTo ?? run.originatingTo,
    accountId: run.originatingAccountId,
    threadId: run.originatingThreadId,
  };
}

export function bindSteeredReplyCompletion(
  operation: ReplyOperation | undefined,
  runId: string,
  run: InternalFollowupRun,
  retainContinuation: () => void,
): void {
  if (!operation || !run.run.internalEventExecution) {
    return;
  }
  const owner: Owner = operation;
  const state = (owner[steeredReplyCompletion] ??= {
    runId,
    route: sourceRoute(run),
    sources: [],
    retained: false,
    retainContinuation,
  });
  state.runId = runId;
  state.route = sourceRoute(run);
  state.retainContinuation = retainContinuation;
  void operation.ownerSettlement
    .then(() => finishSteeredReplyCompletion(operation))
    .catch((error: unknown) =>
      defaultRuntime.error?.(`steered reply completion: ${formatErrorMessage(error)}`),
    );
}

export function adoptSteeredReplyCompletion(
  operation: ReplyOperation,
  run: InternalFollowupRun,
  context: TemplateContext,
  inputId?: string,
): (() => void) | undefined {
  const source = run.queuedFollowupReplyDisposition;
  const state = read(operation);
  if (
    !state ||
    source?.kind !== "deliver" ||
    !source.deliver.ownsCompletion?.(run.originatingChannel) ||
    state.sources.some((entry) => entry.run === run)
  ) {
    return undefined;
  }
  const release = run[replyCallbackCustody]?.retain();
  const delivered = createDeferredCore<boolean>();
  void delivered.promise.catch(() => {});
  const entry: Source = {
    delivery: source,
    run,
    context,
    inputId,
    release,
    payloads: [],
    delivered,
  };
  state.sources.push(entry);
  state.retainContinuation?.();
  return () => {
    const index = state.sources.indexOf(entry);
    if (index !== -1) {
      state.sources.splice(index, 1);
      delivered.resolve(false);
      release?.();
    }
  };
}

export function recordSteeredReplyCompletion(
  operation: ReplyOperation | undefined,
  completion: Completion,
): void {
  const state = read(operation);
  if (state) {
    state.completion = completion;
  }
}

export function retainSteeredReplyCompletion(operation: ReplyOperation | undefined): void {
  const state = read(operation);
  if (state) {
    state.retained = true;
    for (const { delivery } of state.sources) {
      void Promise.resolve()
        .then(() => delivery.deliver.onYielded?.(state.runId))
        .catch((error: unknown) =>
          defaultRuntime.error?.(`steered yield notification: ${formatErrorMessage(error)}`),
        );
    }
  }
}

function canCaptureReply(
  source: Source,
  payload: ReplyPayload | undefined,
  operation: ReplyOperation | undefined,
): boolean {
  const metadata = payload && getReplyPayloadMetadata(payload);
  const inputs =
    metadata?.assistantTranscriptSource?.consumedSteeringInputIds ??
    (!metadata?.precedingInputAnswer ? readConsumedSteeringInputState(operation).ids : undefined);
  if (!inputs) {
    return !metadata?.precedingInputAnswer;
  }
  return source.inputId !== undefined && inputs.includes(source.inputId);
}

export function ownsSteeredReplyRoute(
  operation: ReplyOperation | undefined,
  route: DeliveryContext,
  payload?: ReplyPayload,
): boolean {
  const state = read(operation);
  return Boolean(
    state?.sources.some(
      (source) =>
        channelRouteDedupeKey(sourceRoute(source.run)) === channelRouteDedupeKey(route) &&
        canCaptureReply(source, payload, operation),
    ),
  );
}

export function captureSteeredReplyPayloads(
  operation: ReplyOperation | undefined,
  route?: DeliveryContext,
) {
  const state = read(operation);
  const sources =
    state?.sources.filter(
      ({ run }) =>
        channelRouteDedupeKey(sourceRoute(run)) === channelRouteDedupeKey(route ?? state.route),
    ) ?? [];
  return async (payloads: ReplyPayload[], preparation: "reply-hooked" | "raw") => {
    const suppressed = { visibleReplySent: false, suppression: { reason: "channel_transform" } };
    const captured = new Set<Source>();
    for (const payload of payloads) {
      const matching = sources.filter((source) => canCaptureReply(source, payload, operation));
      if (matching.length === 0) {
        continue;
      }
      const { run, context } = matching[0]!;
      const { createChannelReplyPipeline } =
        await import("../../channels/message/reply-pipeline.js");
      const pipeline = createChannelReplyPipeline({
        cfg: run.run.config,
        agentId: run.run.agentId,
        channel: run.originatingChannel,
        accountId: run.originatingAccountId,
      });
      const beforeDeliver = composeReplyDispatchBeforeDeliver(
        preparation === "raw"
          ? buildInboundReplyPayloadSendingBeforeDeliver(context, { runId: state?.runId })
          : undefined,
        buildProjectedInboundMessageSendingBeforeDeliver(context),
      );
      const normalized = normalizeReplyPayload(payload, {
        ...pipeline,
        responsePrefixContext: pipeline.responsePrefixContextProvider?.(),
      });
      const prepared =
        normalized &&
        (beforeDeliver ? await beforeDeliver(normalized, { kind: "final" }) : normalized);
      if (prepared) {
        for (const source of matching) {
          source.payloads.push(prepared);
          captured.add(source);
        }
      }
    }
    if (captured.size === 0) {
      return suppressed;
    }
    const pending = {
      visibleReplySent: false,
      suppression: { reason: "adapter_returned_no_identity" },
    };
    if (state?.retained) {
      return pending;
    }
    const finalization = Promise.allSettled(
      [...captured].map((source) => source.delivered.promise),
    ).then((results) => {
      const visibleReplySent = results.some(
        (result) => result.status === "fulfilled" && result.value,
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected" && !visibleReplySent) {
        throw failure.reason;
      }
      return { visibleReplySent };
    });
    void finalization.catch(() => {});
    return { visibleReplySent: false, finalization };
  };
}

export async function flushSteeredReplyCompletion(
  operation: ReplyOperation | undefined,
): Promise<void> {
  await waitForSteeredDeliveries(
    (read(operation)?.sources ?? [])
      .filter(({ payloads }) => payloads.length > 0)
      .map(({ run }) => finishSteeredReplyCompletion(operation, undefined, run)),
  );
}

export async function finishSteeredReplyCompletion(
  operation: ReplyOperation | undefined,
  completion?: Completion,
  source?: InternalFollowupRun,
): Promise<void> {
  const state = read(operation);
  if (!state || state.sources.length === 0 || (state.retained && !completion)) {
    return;
  }
  const result = operation?.result;
  const terminal =
    result?.kind === "aborted"
      ? { kind: "aborted" as const }
      : (completion ??
        (operation?.abortSignal.aborted
          ? { kind: "aborted" as const }
          : result?.kind === "failed"
            ? { kind: "failed" as const, error: "Agent run failed" }
            : (state.completion ?? { kind: "aborted" as const })));
  const sources = state.sources.filter((entry) => !source || entry.run === source);
  state.sources = state.sources.filter((entry) => source && entry.run !== source);
  await waitForSteeredDeliveries(
    sources.map(async ({ delivery, run, payloads, release, delivered }) => {
      const visible = terminal.kind === "completed" && delivery.sendPolicy !== "deny";
      try {
        let visibleReplySent: boolean | undefined;
        await delivery.deliver(
          {
            kind: "queued-followup",
            runId: state.runId,
            originatingChannel: run.originatingChannel,
            payloads: visible ? payloads : [],
            completion: terminal,
          },
          (receipt) => {
            visibleReplySent = receipt.visibleReplySent;
          },
        );
        delivered.resolve(visible && (visibleReplySent ?? payloads.length > 0));
      } catch (error) {
        delivered.reject(error);
        throw error;
      } finally {
        release?.();
      }
    }),
  );
}
