import { formatErrorMessage } from "../../infra/errors.js";
import {
  buildInboundReplyPayloadSendingBeforeDeliver,
  buildProjectedInboundMessageSendingBeforeDeliver,
} from "../../infra/outbound/deliver-hooks.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import { defaultRuntime } from "../../runtime.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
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
  release?: () => void;
  payloads: ReplyPayload[];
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
    .then(async () => {
      if (!state.retained) {
        await finishSteeredReplyCompletion(operation);
      }
    })
    .catch((error: unknown) =>
      defaultRuntime.error?.(`steered reply completion: ${formatErrorMessage(error)}`),
    );
}

export function adoptSteeredReplyCompletion(
  operation: ReplyOperation,
  run: InternalFollowupRun,
  context: TemplateContext,
): (() => void) | undefined {
  const source = run.queuedFollowupReplyDisposition;
  const state = read(operation);
  if (
    !state ||
    source?.kind !== "deliver" ||
    !source.deliver.ownsCompletion?.(run.originatingChannel) ||
    state.sources.some((entry) => entry.run === run)
  ) {
    return;
  }
  const release = run[replyCallbackCustody]?.retain();
  const entry: Source = { delivery: source, run, context, release, payloads: [] };
  state.sources.push(entry);
  state.retainContinuation?.();
  return () => {
    const index = state.sources.indexOf(entry);
    if (index !== -1) {
      state.sources.splice(index, 1);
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

export function ownsSteeredReplyRoute(
  operation: ReplyOperation | undefined,
  route: DeliveryContext,
): boolean {
  const state = read(operation);
  return Boolean(
    state?.sources.some(
      ({ run }) => channelRouteDedupeKey(sourceRoute(run)) === channelRouteDedupeKey(route),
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
  return async (payloads: ReplyPayload[], preparation: "reply-hooked" | "raw"): Promise<void> => {
    if (sources.length === 0) {
      return;
    }
    const { run, context } = sources[0]!;
    const { createChannelReplyPipeline } = await import("../../channels/message/reply-pipeline.js");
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
    for (const payload of payloads) {
      if (getReplyPayloadMetadata(payload)?.precedingInputAnswer) {
        continue;
      }
      const normalized = normalizeReplyPayload(payload, {
        ...pipeline,
        responsePrefixContext: pipeline.responsePrefixContextProvider?.(),
      });
      const prepared =
        normalized &&
        (beforeDeliver ? await beforeDeliver(normalized, { kind: "final" }) : normalized);
      if (prepared) {
        for (const source of sources) {
          source.payloads.push(prepared);
        }
      }
    }
  };
}

export async function finishSteeredReplyCompletion(
  operation: ReplyOperation | undefined,
  completion?: Completion,
  source?: InternalFollowupRun,
): Promise<void> {
  const state = read(operation);
  if (!state || state.sources.length === 0) {
    return;
  }
  const result = operation?.result;
  const terminal =
    completion ??
    (operation?.abortSignal.aborted || result?.kind === "aborted"
      ? { kind: "aborted" as const }
      : result?.kind === "failed"
        ? { kind: "failed" as const, error: "Agent run failed" }
        : (state.completion ?? { kind: "aborted" as const }));
  const sources = state.sources.filter((entry) => !source || entry.run === source);
  state.sources = state.sources.filter((entry) => source && entry.run !== source);
  await Promise.all(
    sources.map(({ delivery, run, payloads, release }) =>
      Promise.resolve()
        .then(() =>
          delivery.deliver({
            kind: "queued-followup",
            runId: state.runId,
            originatingChannel: run.originatingChannel,
            payloads:
              terminal.kind === "completed" && delivery.sendPolicy !== "deny" ? payloads : [],
            completion: terminal,
          }),
        )
        .finally(release),
    ),
  );
}
