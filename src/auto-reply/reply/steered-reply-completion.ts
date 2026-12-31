import { createChannelReplyPipeline } from "../../channels/message/reply-pipeline.js";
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
  run: InternalFollowupRun;
  context: TemplateContext;
  release?: () => void;
  payloads: ReplyPayload[];
};
const steeredReplyCompletion = Symbol.for("openclaw.steeredReplyCompletion");
type Owner = ReplyOperation & {
  [steeredReplyCompletion]?: {
    runId: string;
    event: boolean;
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
  if (!operation) {
    return;
  }
  const owner: Owner = operation;
  const state = (owner[steeredReplyCompletion] ??= {
    runId,
    event: Boolean(run.run.internalEventExecution),
    route: sourceRoute(run),
    sources: [],
    retained: false,
    retainContinuation,
  });
  state.runId = runId;
  state.event = Boolean(run.run.internalEventExecution);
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
): void {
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
  state.sources.push({ run, context, release, payloads: [] });
  state.retainContinuation?.();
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
    for (const { run } of state.sources) {
      const source = run.queuedFollowupReplyDisposition;
      if (source?.kind === "deliver") {
        void (async () => source.deliver.onYielded?.(state.runId))().catch((error: unknown) =>
          defaultRuntime.error?.(`steered yield notification: ${formatErrorMessage(error)}`),
        );
      }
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
        (route || !state.event || state.retained) &&
        channelRouteDedupeKey(sourceRoute(run)) === channelRouteDedupeKey(route ?? state.route),
    ) ?? [];
  return async (
    payloads: ReplyPayload[],
    preparation: "prepared" | "reply-hooked" | "raw",
  ): Promise<void> => {
    if (sources.length === 0) {
      return;
    }
    let prepared = payloads.filter(
      (payload) => !getReplyPayloadMetadata(payload)?.precedingInputAnswer,
    );
    if (preparation !== "prepared") {
      const { run, context } = sources[0]!;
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
      prepared = prepared.flatMap(
        (payload) =>
          normalizeReplyPayload(payload, {
            ...pipeline,
            responsePrefixContext: pipeline.responsePrefixContextProvider?.(),
          }) ?? [],
      );
      const hooked: ReplyPayload[] = [];
      for (const payload of prepared) {
        const next = beforeDeliver ? await beforeDeliver(payload, { kind: "final" }) : payload;
        if (next) {
          hooked.push(next);
        }
      }
      prepared = hooked;
    }
    for (const source of sources) {
      source.payloads.push(...prepared);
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
  const sources = source
    ? state.sources.filter((entry) => entry.run === source)
    : state.sources.splice(0);
  if (source) {
    state.sources = state.sources.filter((entry) => entry.run !== source);
  }
  await Promise.all(
    sources.map(async ({ run, payloads, release }) => {
      try {
        const disposition = run.queuedFollowupReplyDisposition;
        if (disposition?.kind === "deliver") {
          await disposition.deliver({
            kind: "queued-followup",
            runId: state.runId,
            originatingChannel: run.originatingChannel,
            payloads:
              terminal.kind === "completed" && disposition.sendPolicy !== "deny" ? payloads : [],
            completion: terminal,
          });
        }
      } finally {
        release?.();
      }
    }),
  );
}
