import { setTimeout as sleep } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage, toStringifiedError } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type {
  QaBusEditMessageInput,
  QaBusEvent,
  QaBusInboundMessageInput,
  QaBusMessage,
  QaBusOutboundMessageInput,
  QaBusReadMessageInput,
  QaBusSearchMessagesInput,
  QaBusStateSnapshot,
  QaBusWaitForInput,
} from "openclaw/plugin-sdk/qa-channel-protocol";
import type { QaRunnerCliRegistration } from "openclaw/plugin-sdk/qa-runner-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { QaBusState } from "./bus-state.js";
import { QaSuiteInfraError } from "./errors.js";
import { extractQaFailureReplyText } from "./reply-failure.js";

type QaTransportAdapterDefinition = Awaited<
  ReturnType<NonNullable<QaRunnerCliRegistration["adapterFactory"]>["create"]>
>;

type QaReadyParams = Parameters<QaTransportAdapterDefinition["waitReady"]>[0];

export async function waitForQaTransportAccountReady(
  params: QaReadyParams & {
    gateway: QaReadyParams["gateway"] & { cfg?: OpenClawConfig };
    accountId: string;
    channel: string;
  },
): Promise<void> {
  const timeoutMs =
    params.timeoutMs ??
    resolveTimeoutMs("plugin.qa-lab.transport-ready", 45_000, params.gateway.cfg);
  const pollIntervalMs = params.pollIntervalMs ?? 500;
  const probeTimeoutMs = resolveTimeoutMs(
    "plugin.qa-lab.transport-status-probe",
    2_000,
    params.gateway.cfg,
  );
  const rpcTimeoutMs = resolveTimeoutMs(
    "plugin.qa-lab.transport-status-rpc",
    5_000,
    params.gateway.cfg,
  );
  const deadline = Date.now() + timeoutMs;
  let lastAccountStatus = `no ${params.channel} accounts reported`;
  let lastProbeError: string | undefined;

  while (Date.now() < deadline) {
    const remainingMs = Math.max(1, deadline - Date.now());
    try {
      const payload = (await params.gateway.call(
        "channels.status",
        { probe: false, timeoutMs: Math.min(probeTimeoutMs, remainingMs) },
        { timeoutMs: Math.min(rpcTimeoutMs, remainingMs) },
      )) as {
        channelAccounts?: Record<
          string,
          Array<{
            accountId?: string;
            connected?: boolean;
            lastError?: string | null;
            lifecycle?: string;
            restartPending?: boolean;
            running?: boolean;
          }>
        >;
      };
      const accounts = payload.channelAccounts?.[params.channel] ?? [];
      const account = accounts.find((entry) => entry.accountId === params.accountId);
      lastProbeError = undefined;
      lastAccountStatus = account
        ? JSON.stringify({
            accountId: account.accountId ?? null,
            running: account.running ?? null,
            connected: account.connected ?? null,
            lifecycle: account.lifecycle ?? null,
            restartPending: account.restartPending ?? null,
            lastError: account.lastError ?? null,
          })
        : accounts.length > 0
          ? `${params.channel} account "${params.accountId}" not reported; available accounts: ${accounts
              .map((entry) => entry.accountId ?? "unknown")
              .join(", ")}`
          : `no ${params.channel} accounts reported`;

      if (
        account?.running === true &&
        account.connected === true &&
        account.lifecycle === "ready" &&
        account.restartPending !== true
      ) {
        return;
      }
    } catch (error) {
      lastProbeError = formatErrorMessage(error);
    }
    const remainingSleepMs = deadline - Date.now();
    if (remainingSleepMs > 0) {
      await sleep(Math.min(pollIntervalMs, remainingSleepMs));
    }
  }

  throw new QaSuiteInfraError(
    "transport_ready_timeout",
    [
      `timed out after ${timeoutMs}ms waiting for ${params.channel} ready`,
      `last status: ${lastAccountStatus}`,
      ...(lastProbeError ? [`last check error: ${lastProbeError}`] : []),
    ].join("; "),
  );
}

export type QaTransportActionName = QaTransportAdapterDefinition["supportedActions"][number];
export type QaTransportReportParams = Parameters<
  QaTransportAdapterDefinition["createReportNotes"]
>[0];
export type QaTransportGatewayConfig = ReturnType<
  QaTransportAdapterDefinition["createGatewayConfig"]
>;

export type QaTransportPolicy = NonNullable<
  Parameters<NonNullable<QaRunnerCliRegistration["adapterFactory"]>["create"]>[0]["adapterOptions"]
>["transportPolicy"];

export type QaTransportState = {
  reset: () => void | Promise<void>;
  getSnapshot: () => QaBusStateSnapshot;
  waitForMatch?: QaBusState["waitForMatch"];
  addInboundMessage: (input: QaBusInboundMessageInput) => QaBusMessage | Promise<QaBusMessage>;
  addOutboundMessage: (input: QaBusOutboundMessageInput) => QaBusMessage | Promise<QaBusMessage>;
  editMessage?: (input: QaBusEditMessageInput) => QaBusMessage | Promise<QaBusMessage>;
  readMessage: (
    input: QaBusReadMessageInput,
  ) => QaBusMessage | null | undefined | Promise<QaBusMessage | null | undefined>;
  searchMessages: (input: QaBusSearchMessagesInput) => QaBusMessage[] | Promise<QaBusMessage[]>;
  waitFor: (input: QaBusWaitForInput) => Promise<unknown>;
};

type QaTransportFailureCursorSpace = "all" | "outbound";

type QaTransportFailureAssertionOptions = {
  accountId?: string;
  sinceIndex?: number;
  cursorSpace?: QaTransportFailureCursorSpace;
};

type QaTransportOutboundMatch = {
  conversation?: QaBusInboundMessageInput["conversation"];
  senderId?: string;
  sinceIndex?: number;
  textIncludes?: string;
  threadId?: string;
  timeoutMs?: number;
};

type QaTransportWaitForNoOutboundInput = {
  quietMs?: number;
  sinceIndex?: number;
};

type QaTransportOutboundSequenceHandler = NonNullable<
  QaTransportAdapterDefinition["waitForOutboundSequence"]
>;
type QaTransportOutboundSequence = Awaited<ReturnType<QaTransportOutboundSequenceHandler>>;
export type QaTransportOutboundEvent = QaTransportOutboundSequence["events"][number];
export type QaTransportOutboundSequenceMatch = Parameters<QaTransportOutboundSequenceHandler>[0];
export type QaTransportNativeCommandInput = Parameters<
  NonNullable<QaTransportAdapterDefinition["sendNativeCommand"]>
>[0];

function defaultQaTransportConditionTimeoutMs() {
  return resolveTimeoutMs("plugin.qa-lab.transport-condition", 15_000);
}

export async function waitForQaTransportCondition<T>(
  check: () => T | Promise<T | null | undefined> | null | undefined,
  timeoutMs = defaultQaTransportConditionTimeoutMs(),
  intervalMs = 100,
  describeTimeout?: () => string,
): Promise<T> {
  const pollIntervalMs = resolveTimerTimeoutMs(intervalMs, 100, 0);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await check();
    if (value !== null && value !== undefined) {
      return value;
    }
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
  const details = describeTimeout?.().trim();
  throw new Error(`timed out after ${timeoutMs}ms${details ? `; ${details}` : ""}`);
}

export function findFailureOutboundMessage(
  state: QaTransportState,
  options?: QaTransportFailureAssertionOptions,
) {
  return findFailureInSnapshot(state.getSnapshot(), options);
}

function findFailureInSnapshot(
  snapshot: QaBusStateSnapshot,
  options?: QaTransportFailureAssertionOptions,
) {
  const cursorSpace = options?.cursorSpace ?? "outbound";
  const observedMessages =
    cursorSpace === "all"
      ? snapshot.messages.slice(options?.sinceIndex ?? 0)
      : snapshot.messages
          .filter((message) => message.direction === "outbound")
          .slice(options?.sinceIndex ?? 0);
  return observedMessages.find(
    (message) =>
      message.direction === "outbound" &&
      (!options?.accountId || message.accountId === options.accountId) &&
      Boolean(extractQaFailureReplyText(message)),
  );
}

function assertNoFailureReplies(
  snapshot: QaBusStateSnapshot,
  options?: QaTransportFailureAssertionOptions,
) {
  const failureMessage = findFailureInSnapshot(snapshot, options);
  if (failureMessage) {
    throw new Error(extractQaFailureReplyText(failureMessage) ?? failureMessage.text);
  }
}

const QA_TRANSPORT_TIMEOUT_EVENT_LIMIT = 8;

function describeQaTransportTimeout(params: {
  accountId: string;
  describeTransportState?: () => string;
  state: QaTransportState;
}) {
  const eventKinds = params.state
    .getSnapshot()
    .events.filter((event) => event.accountId === params.accountId)
    .slice(-QA_TRANSPORT_TIMEOUT_EVENT_LIMIT)
    .map((event) => event.kind);
  let transportState: string | undefined;
  try {
    transportState = params.describeTransportState?.().trim();
  } catch {
    transportState = "transport state unavailable";
  }
  return [
    transportState,
    `final bus-event kinds=[${eventKinds.length > 0 ? eventKinds.join(",") : "none"}]`,
  ]
    .filter(Boolean)
    .join("; ");
}

export type QaTransportAdapter = Omit<
  QaTransportAdapterDefinition,
  "assertTransportHealthy" | "resetTransport"
> &
  ReturnType<typeof createQaTransportStateMethods> & {
    resolveReadyTimeoutMs?: (cfg?: OpenClawConfig) => number;
    configureScenarioGateway?: (cfg: OpenClawConfig, primaryModel: string) => OpenClawConfig;
    waitForCompletedReply?: (input: {
      inbound: QaBusMessage;
      gateway: Parameters<QaTransportAdapterDefinition["waitReady"]>[0]["gateway"];
      timeoutMs?: number;
    }) => Promise<QaBusMessage>;
  };

export async function sendQaTransportNativeCommand(
  transport: Pick<QaTransportAdapter, "sendInbound">,
  input: QaTransportNativeCommandInput,
): Promise<void> {
  const { command, ...message } = input;
  await transport.sendInbound({
    ...message,
    text: `/${command}`,
    nativeCommand: { name: command.split(/\s+/u, 1)[0] ?? command },
  });
}

export function createQaPollingErrorState(isStopped: () => boolean) {
  let failure: Error | undefined;
  return {
    capture: (error: unknown) => {
      if (!isStopped()) {
        failure = toStringifiedError(error);
      }
    },
    assertHealthy() {
      if (failure) {
        throw failure;
      }
    },
  };
}

export function createQaTransportStateMethods(params: {
  accountId: string;
  state: QaTransportState;
  assertTransportHealthy?: () => void;
  describeTransportState?: () => string;
}) {
  const { state, accountId } = params;
  const assertTransportHealthy = params.assertTransportHealthy ?? (() => undefined);
  const describeTimeout = () => describeQaTransportTimeout(params);
  const outboundSince = (sinceIndex = 0, snapshot = state.getSnapshot()) =>
    snapshot.messages
      .filter((message) => message.direction === "outbound")
      .slice(sinceIndex)
      .filter((message) => message.accountId === accountId);
  return {
    state,
    reset: async () => {
      assertTransportHealthy();
      await state.reset();
    },
    async sendInbound(input: QaBusInboundMessageInput) {
      return await state.addInboundMessage(input);
    },
    waitForCondition: async <T>(
      check: () => T | Promise<T | null | undefined> | null | undefined,
      timeoutMs?: number,
      intervalMs?: number,
    ): Promise<T> => {
      const failureOptions = {
        accountId,
        sinceIndex: state.getSnapshot().messages.length,
        cursorSpace: "all" as const,
      };
      return await waitForQaTransportCondition(
        async () => {
          assertNoFailureReplies(state.getSnapshot(), failureOptions);
          assertTransportHealthy();
          const value = await check();
          assertNoFailureReplies(state.getSnapshot(), failureOptions);
          return value;
        },
        timeoutMs,
        intervalMs,
        describeTimeout,
      );
    },
    waitForNoOutbound: async (input: QaTransportWaitForNoOutboundInput = {}) => {
      assertTransportHealthy();
      const quietMs = resolveTimerTimeoutMs(input.quietMs, 1_200, 0);
      await sleep(quietMs);
      assertTransportHealthy();
      assertNoFailureReplies(state.getSnapshot(), {
        accountId,
        sinceIndex: input.sinceIndex,
        cursorSpace: "outbound",
      });
      const observed = outboundSince(input.sinceIndex);
      if (observed.length > 0) {
        const summary = observed.map((message) => `${message.id}:${message.text}`).join("\n");
        throw new Error(`expected no outbound messages for ${quietMs}ms, saw:\n${summary}`);
      }
    },
    waitForOutbound: async (input: QaTransportOutboundMatch) => {
      const check = (snapshot: QaBusStateSnapshot) => {
        assertTransportHealthy();
        assertNoFailureReplies(snapshot, {
          accountId,
          sinceIndex: input.sinceIndex,
          cursorSpace: "outbound",
        });
        return (
          outboundSince(input.sinceIndex, snapshot).find(
            (message) =>
              !message.deleted &&
              (!input.conversation ||
                (message.conversation.id === input.conversation.id &&
                  message.conversation.kind === input.conversation.kind)) &&
              (!input.senderId || message.senderId === input.senderId) &&
              (!input.threadId || message.threadId === input.threadId) &&
              (!input.textIncludes || message.text.includes(input.textIncludes)),
          ) ?? null
        );
      };
      const timeoutMs = input.timeoutMs ?? defaultQaTransportConditionTimeoutMs();
      if (state.waitForMatch) {
        return await state.waitForMatch(check, timeoutMs, {
          assertHealthy: assertTransportHealthy,
          describeTimeout,
        });
      }
      return await waitForQaTransportCondition(
        () => check(state.getSnapshot()),
        timeoutMs,
        undefined,
        describeTimeout,
      );
    },
  };
}

export function createQaStateBackedTransportAdapter(
  state: QaTransportState,
  params: QaTransportAdapterDefinition,
): QaTransportAdapter {
  const { assertTransportHealthy, resetTransport, ...definition } = params;
  const methods = createQaTransportStateMethods({ ...params, state });
  return {
    ...methods,
    ...definition,
    async reset() {
      await resetTransport?.();
      await methods.reset();
    },
    waitForOutboundSequence:
      params.waitForOutboundSequence ??
      (async (input) =>
        await waitForQaTransportOutboundSequence({
          accountId: params.accountId,
          input,
          readEvents: () => {
            assertTransportHealthy?.();
            return state.getSnapshot().events;
          },
          describeTimeout: () => describeQaTransportTimeout({ ...params, state }),
        })),
  };
}

function normalizeQaTransportOutboundEvent(
  event: QaBusEvent | QaTransportOutboundEvent,
): QaTransportOutboundEvent | null {
  switch (event.kind) {
    case "sent":
    case "edited":
    case "deleted":
      return event;
    case "outbound-message":
      return { cursor: event.cursor, kind: "sent", message: event.message };
    case "message-edited":
      return { cursor: event.cursor, kind: "edited", message: event.message };
    case "message-deleted":
      return { cursor: event.cursor, kind: "deleted", message: event.message };
    default:
      return null;
  }
}

export async function waitForQaTransportOutboundSequence(params: {
  accountId: string;
  input: QaTransportOutboundSequenceMatch;
  readEvents: () =>
    | readonly (QaBusEvent | QaTransportOutboundEvent)[]
    | Promise<readonly (QaBusEvent | QaTransportOutboundEvent)[]>;
  describeTimeout?: () => string;
}): Promise<QaTransportOutboundSequence> {
  const minimumPreviewEvents = params.input.minimumPreviewEvents ?? 1;
  const finalSettleMs = params.input.finalSettleMs ?? 300;
  let stableCursor: number | null = null;
  let stableSince = 0;
  return await waitForQaTransportCondition(
    async () => {
      const ownedEvents = (await params.readEvents())
        .filter((event) => event.cursor > (params.input.sinceCursor ?? 0))
        .map(normalizeQaTransportOutboundEvent)
        .filter((event): event is QaTransportOutboundEvent => event !== null)
        .filter(
          ({ message }) =>
            message.accountId === params.accountId && message.direction === "outbound",
        );
      for (const { kind, message } of ownedEvents) {
        const failureReply =
          kind === "deleted" || message.deleted ? undefined : extractQaFailureReplyText(message);
        if (failureReply) {
          throw new Error(failureReply);
        }
      }
      const events = ownedEvents.filter(
        ({ message }) =>
          (!params.input.conversationId ||
            message.conversation.id === params.input.conversationId) &&
          (!params.input.threadId || message.threadId === params.input.threadId),
      );
      const candidate = events.findLast(
        ({ kind, message }) =>
          kind !== "deleted" &&
          !message.deleted &&
          message.text.includes(params.input.finalTextIncludes),
      );
      if (!candidate) {
        return undefined;
      }
      const finalLineage = events.filter(({ message }) => message.id === candidate.message.id);
      const latest = finalLineage.at(-1);
      if (
        !latest ||
        latest.kind === "deleted" ||
        latest.message.deleted ||
        !latest.message.text.includes(params.input.finalTextIncludes)
      ) {
        stableCursor = null;
        return undefined;
      }
      const previewEvents = events.filter(
        ({ cursor, kind, message }) =>
          cursor < candidate.cursor &&
          kind !== "deleted" &&
          !message.text.includes(params.input.finalTextIncludes),
      );
      if (previewEvents.length < minimumPreviewEvents) {
        return undefined;
      }
      const sequenceCursors = new Set(
        [...previewEvents, ...finalLineage].map(({ cursor }) => cursor),
      );
      const sequenceEvents = events.filter(({ cursor }) => sequenceCursors.has(cursor));
      if (stableCursor !== latest.cursor) {
        stableCursor = latest.cursor;
        stableSince = Date.now();
        return finalSettleMs === 0 ? { events: sequenceEvents, final: latest.message } : undefined;
      }
      if (Date.now() - stableSince < finalSettleMs) {
        return undefined;
      }
      return {
        events: sequenceEvents,
        final: latest.message,
      };
    },
    params.input.timeoutMs,
    undefined,
    params.describeTimeout,
  );
}
