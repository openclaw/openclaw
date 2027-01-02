import {
  createChannelInboundEnvelopeBuilderAsync,
  readAgentRunTerminalOutcome,
} from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logError } from "openclaw/plugin-sdk/logging-core";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { filterA2aReplyPayload } from "./reply-payload.js";
import type { A2aTaskStore } from "./task-store.js";
import type { ResolvedA2aChannelAccount } from "./types.js";

type QueuedReplyBatch = Parameters<NonNullable<GetReplyOptions["onQueuedFollowupReplyBatch"]>>[0];
type RunCompletion = Exclude<QueuedReplyBatch["completion"], { kind: "progress" }>;
type ActiveA2aRun = {
  finals: ReplyPayload[];
  completion?: RunCompletion;
  steered: Array<(completion: RunCompletion) => Promise<boolean>>;
};
const activeRuns = new Map<string, ActiveA2aRun>();

export async function dispatchA2aInbound(params: {
  account: ResolvedA2aChannelAccount;
  config: OpenClawConfig;
  channelRuntime: PluginRuntime["channel"];
  store: A2aTaskStore;
  taskId: string;
  contextId: string;
  messageId: string;
  peerName: string;
  text: string;
  signal?: AbortSignal;
}): Promise<void> {
  const reportPersistenceError = (error: unknown) => {
    logError(`A2A task persistence failed: ${String(error)}`);
  };
  if (params.text.trimStart().startsWith("/")) {
    await params.store.reject(
      params.taskId,
      "A2A peers cannot execute slash commands. Send a task in plain text; only users can issue commands.",
    );
    return;
  }
  const route = resolveAgentRoute({
    cfg: params.config,
    channel: "a2a",
    accountId: params.account.accountId,
    peer: { kind: "direct", id: `${params.peerName}:${params.contextId}` },
    parentPeer: { kind: "direct", id: params.peerName },
    dmScope: "per-account-channel-peer",
  });
  const ingress = await params.channelRuntime.inbound.ingress.resolveStable({
    channelId: "a2a",
    accountId: params.account.accountId,
    cfg: params.config,
    identity: { key: "sender", entryIdPrefix: "a2a-entry" },
    subject: { stableId: params.peerName },
    conversation: { kind: "direct", id: params.contextId },
    contextBinding: {
      agentId: route.agentId,
      sessionKey: route.sessionKey,
      messageId: params.messageId,
      inboundEventKind: "user_request",
    },
    dmPolicy: "allowlist",
    allowFrom: Object.keys(params.account.config.peers ?? {}),
  });
  if (ingress.ingress.admission !== "dispatch") {
    await params.store.reject(params.taskId, "A2A peer was blocked by channel ingress policy");
    return;
  }

  const timestamp = Date.now();
  const target = `a2a:${params.peerName}`;
  const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({
    cfg: params.config,
    route,
  });
  const body = buildEnvelope({
    channel: "A2A",
    from: params.peerName,
    timestamp,
    body: params.text,
  });
  const ctxPayload = params.channelRuntime.inbound.buildContext({
    channel: "a2a",
    accountId: route.accountId ?? params.account.accountId,
    messageId: params.messageId,
    messageIdFull: params.messageId,
    timestamp,
    from: target,
    sender: { id: params.peerName, name: params.peerName },
    conversation: {
      kind: "direct",
      id: params.contextId,
      label: `${params.peerName}: ${params.contextId}`,
    },
    route: {
      agentId: route.agentId,
      dmScope: route.dmScope,
      accountId: route.accountId,
      routeSessionKey: route.sessionKey,
      dispatchSessionKey: route.sessionKey,
    },
    reply: { to: target, originatingTo: target },
    message: {
      body,
      bodyForAgent: params.text,
      rawBody: params.text,
      commandBody: params.text,
    },
    channelIngress: ingress,
    extra: { CommandInterpretationSuppressed: true },
  });

  const settle = async (
    payloads: readonly ReplyPayload[],
    completion: RunCompletion,
  ): Promise<boolean> => {
    if (completion.kind !== "completed") {
      // Other notices can carry host diagnostics, which a peer must not read.
      const notice =
        completion.kind === "failed" && completion.noticeIsPeerSafe ? completion.notice : undefined;
      await params.store.fail(params.taskId, notice ?? `Agent run ${completion.kind}`);
      return false;
    }
    const text = payloads
      .filter((payload) => filterA2aReplyPayload(payload) !== null)
      .map((payload) => payload.text)
      .filter(Boolean)
      .join("\n\n");
    // The store ends the task as failed when it refuses the answer.
    const task = await params.store.complete(params.taskId, text);
    return Boolean(text) && task?.status.state === "TASK_STATE_COMPLETED";
  };
  const run: ActiveA2aRun = { finals: [], steered: [] };
  let completionRetained = false;
  const finishRun = async (completion: RunCompletion, own?: Promise<boolean>) => {
    if (activeRuns.get(route.sessionKey) === run) {
      activeRuns.delete(route.sessionKey);
    }
    run.completion = completion;
    // Each task writes on its own, so one failed write must not stop or hide another.
    const results = await Promise.allSettled([
      ...(own ? [own] : []),
      ...run.steered.map((settleSteered) => settleSteered(completion)),
    ]);
    const stored = results.some((result) => result.status === "fulfilled" && result.value);
    for (const result of results) {
      if (result.status === "fulfilled") {
        continue;
      }
      if (!stored) {
        throw result.reason;
      }
      reportPersistenceError(result.reason);
    }
    return stored;
  };
  const settleBatch = async (batch: QueuedReplyBatch) => {
    if (batch.completion.kind === "progress") {
      return { visibleReplySent: false };
    }
    run.finals.push(...batch.payloads);
    return {
      visibleReplySent: await finishRun(batch.completion, settle(batch.payloads, batch.completion)),
    };
  };
  const deliverQueuedReply: NonNullable<GetReplyOptions["onQueuedFollowupReplyBatch"]> = async (
    batch,
  ) => {
    await settleBatch(batch);
  };
  deliverQueuedReply.deliverWithReceipt = settleBatch;
  deliverQueuedReply.ownsCompletion = (channel) => channel === "a2a";
  deliverQueuedReply.onYielded = () => {
    completionRetained = true;
    if (activeRuns.get(route.sessionKey) === run) {
      activeRuns.delete(route.sessionKey);
    }
  };

  const activeRun = activeRuns.get(route.sessionKey);
  if (!activeRun) {
    activeRuns.set(route.sessionKey, run);
  }
  let queuedAsFollowup = false;
  let runStarted = false;
  let runFailed = false;
  let runCompleted = false;
  try {
    const dispatch = await params.channelRuntime.inbound.dispatch({
      cfg: params.config,
      channel: "a2a",
      accountId: params.account.accountId,
      route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
      ctxPayload,
      delivery: {
        deliver: async (payload, info) => {
          // The task still waits, so this reply is not its answer and must not count as sent.
          if (completionRetained) {
            return { visibleReplySent: false, suppression: { reason: "channel_transform" } };
          }
          if (info.kind === "final") {
            run.finals.push(payload);
            await params.store.complete(params.taskId, payload.text);
          }
          return undefined;
        },
        onError: (error) => {
          if (completionRetained) {
            return;
          }
          runFailed = true;
          void params.store.fail(params.taskId, error).catch(reportPersistenceError);
        },
      },
      replyOptions: {
        abortSignal: params.signal,
        turnAdoptionLifecycle: {
          abortSignal: params.signal,
          onAdopted: () => undefined,
          onAbandoned: async () => {
            await params.store.fail(params.taskId, "Queued turn was discarded before it ran");
          },
        },
        sourceReplyDeliveryMode: "automatic",
        onQueuedFollowupReplyBatch: deliverQueuedReply,
        onPreparedAgentRunStart: () => {
          runStarted = true;
          activeRuns.set(route.sessionKey, run);
        },
        onAgentRunTerminalOutcome: (outcome) => {
          if (completionRetained) {
            return;
          }
          if (outcome === "completed") {
            runCompleted = true;
          } else {
            runFailed ||= outcome === "failed";
            void params.store
              .fail(params.taskId, `Agent run ${outcome}`)
              .catch(reportPersistenceError);
          }
        },
      },
      replyPipeline: {},
    });
    if (completionRetained) {
      return;
    }
    if (dispatch.admission.kind !== "dispatch") {
      await params.store.reject(
        params.taskId,
        `A2A channel declined the turn: ${dispatch.admission.kind}`,
      );
    } else if (!dispatch.dispatched) {
      await params.store.fail(
        params.taskId,
        "A2A channel accepted the turn without dispatching it",
      );
    } else if (dispatch.dispatchResult.deferredToActiveRun === "steer" && activeRun) {
      const from = activeRun.finals.length;
      const settleSteered = (completion: RunCompletion) =>
        settle(activeRun.finals.slice(from), completion);
      if (activeRun.completion) {
        await settleSteered(activeRun.completion);
      } else {
        activeRun.steered.push(settleSteered);
      }
    } else if (dispatch.dispatchResult.deferredToActiveRun === "followup") {
      queuedAsFollowup = true;
      if (!runStarted && activeRuns.get(route.sessionKey) === run) {
        activeRuns.delete(route.sessionKey);
      }
    } else if (!dispatch.dispatchResult.deferredToActiveRun) {
      if (readAgentRunTerminalOutcome(dispatch.dispatchResult) === "aborted") {
        await params.store.fail(params.taskId, "Agent run aborted");
      } else {
        await params.store.complete(params.taskId, undefined);
      }
    }
  } catch (error) {
    if (!completionRetained) {
      runFailed = true;
      throw error;
    }
  } finally {
    if (!queuedAsFollowup && !completionRetained) {
      await finishRun(
        runFailed
          ? { kind: "failed", error: "Agent run failed" }
          : runCompleted
            ? { kind: "completed" }
            : { kind: "aborted" },
      );
    }
  }
}
