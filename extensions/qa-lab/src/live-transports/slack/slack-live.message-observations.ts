import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { QaGatewayChild } from "../../gateway-child.js";
import { waitForLiveQaChannelAccount } from "../shared/live-channel-status.js";
import {
  type SlackChannelReadinessMode,
  SLACK_QA_READY_STABILITY_MS,
  type SlackAuthIdentity,
  type SlackObservedMessage,
  type SlackMessage,
  type SlackQaWebClient as WebClient,
} from "./slack-live.contracts.js";
import {
  listSlackMessages,
  listSlackThreadMessages,
  recordSlackObservedMessage,
  isSutSlackMessage,
} from "./slack-live.observations.js";

type SlackScenarioObservationContext = {
  channelId: string;
  matchText: string;
  observedMessages: SlackObservedMessage[];
  observationScenarioId: string;
  sentTs: string;
  sutIdentity: SlackAuthIdentity;
};

function recordSlackScenarioMessage(
  params: SlackScenarioObservationContext,
  message: SlackMessage,
  observedKeys?: Set<string>,
) {
  if (
    !message.ts ||
    message.ts === params.sentTs ||
    !isSutSlackMessage(message, params.sutIdentity)
  ) {
    return undefined;
  }
  const text = message.text ?? "";
  const matchedScenario = text.includes(params.matchText);
  const observedKey = `${params.channelId}:${message.ts}`;
  if (!observedKeys?.has(observedKey)) {
    observedKeys?.add(observedKey);
    recordSlackObservedMessage({
      ...params,
      message,
    });
  }
  return matchedScenario ? message : undefined;
}

function recordSlackScenarioMessages(
  params: SlackScenarioObservationContext,
  messages: SlackMessage[],
) {
  let matchedMessage: SlackMessage | undefined;
  for (const message of messages) {
    const match = recordSlackScenarioMessage(params, message);
    matchedMessage ??= match;
  }
  return matchedMessage;
}

export async function waitForSlackScenarioReply(
  params: SlackScenarioObservationContext & {
    client: WebClient;
    threadTs?: string;
    timeoutMs: number;
  },
) {
  const startedAt = Date.now();
  const inspectMessages = (messages: SlackMessage[]) => {
    const matchedMessage = recordSlackScenarioMessages(params, messages);
    return matchedMessage
      ? { message: matchedMessage, observedAt: new Date().toISOString() }
      : undefined;
  };

  while (Date.now() - startedAt < params.timeoutMs) {
    const channelMessages = await listSlackMessages({
      channelId: params.channelId,
      client: params.client,
      oldestTs: params.sentTs,
    });
    const channelReply = inspectMessages(channelMessages);
    if (channelReply) {
      return channelReply;
    }

    try {
      const threadMessages = await listSlackThreadMessages({
        channelId: params.channelId,
        client: params.client,
        threadTs: params.threadTs ?? params.sentTs,
      });
      const threadReply = inspectMessages(threadMessages);
      if (threadReply) {
        return threadReply;
      }
    } catch (error) {
      throw new Error(
        `Slack conversations.replies failed while waiting for ${params.observationScenarioId}: ${formatErrorMessage(error)}`,
        { cause: error },
      );
    }
    await sleep(1_000);
  }
  throw new Error(`timed out after ${params.timeoutMs}ms waiting for Slack message`);
}

export async function observeSlackScenarioMessages(
  params: SlackScenarioObservationContext & {
    client: WebClient;
    settleMs: number;
    threadTs?: string;
  },
) {
  const startedAt = Date.now();

  while (true) {
    recordSlackScenarioMessages(
      params,
      await listSlackMessages({
        channelId: params.channelId,
        client: params.client,
        oldestTs: params.sentTs,
      }),
    );
    try {
      recordSlackScenarioMessages(
        params,
        await listSlackThreadMessages({
          channelId: params.channelId,
          client: params.client,
          threadTs: params.threadTs ?? params.sentTs,
        }),
      );
    } catch (error) {
      throw new Error(
        `Slack conversations.replies failed while settling ${params.observationScenarioId}: ${formatErrorMessage(error)}`,
        { cause: error },
      );
    }
    const remainingMs = params.settleMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      return;
    }
    await sleep(Math.min(1_000, remainingMs));
  }
}

export async function waitForSlackNoReply(
  params: SlackScenarioObservationContext & { client: WebClient; timeoutMs: number },
) {
  const startedAt = Date.now();
  const observedKeys = new Set(
    params.observedMessages.map((message) => `${message.channelId}:${message.ts}`),
  );
  let elapsedMs = Date.now() - startedAt;
  while (elapsedMs < params.timeoutMs) {
    const messages = await listSlackMessages({
      channelId: params.channelId,
      client: params.client,
      oldestTs: params.sentTs,
    });
    for (const message of messages) {
      if (recordSlackScenarioMessage(params, message, observedKeys)) {
        throw new Error("unexpected Slack SUT reply observed");
      }
    }
    elapsedMs = Date.now() - startedAt;
    const remainingMs = params.timeoutMs - elapsedMs;
    if (remainingMs > 0) {
      await sleep(Math.min(1_000, remainingMs));
    }
    elapsedMs = Date.now() - startedAt;
  }
}

export async function waitForSlackChannelStable(
  gateway: QaGatewayChild,
  accountId: string,
  mode: SlackChannelReadinessMode,
  options?: { timeoutMs?: number; cfg?: OpenClawConfig },
) {
  const cfg = options?.cfg ?? gateway.cfg;
  const timeoutMs =
    options?.timeoutMs ??
    parseStrictPositiveInteger(process.env.OPENCLAW_QA_TRANSPORT_READY_TIMEOUT_MS) ??
    resolveTimeoutMs("plugin.qa-lab.slack.ready", 45_000, cfg);
  const deadline = Date.now() + timeoutMs;
  let readySince: number | undefined;
  let remainingMs = deadline - Date.now();
  while (remainingMs > 0) {
    const readyStatus = await waitForLiveQaChannelAccount({
      gateway,
      channel: "slack",
      accountId,
      timeoutMs: remainingMs,
      cfg,
      pollMs: 500,
      isReady: (status) =>
        Boolean(status.running) &&
        status.restartPending !== true &&
        status.lastError == null &&
        status.connected !== false &&
        (mode === "started" || status.connected === true),
      describeTimeout: (status) => {
        const lastStatus = status && {
          connected: status.connected,
          lastConnectedAt: status.lastConnectedAt,
          lastDisconnect: status.lastDisconnect,
          lastError: status.lastError,
          restartPending: status.restartPending,
          running: status.running,
        };
        return (
          `slack account "${accountId}" did not become ready` +
          (lastStatus ? `; last status: ${JSON.stringify(lastStatus)}` : "")
        );
      },
    });
    const observedAt = Date.now();
    readySince =
      typeof readyStatus.lastConnectedAt === "number" && readyStatus.lastConnectedAt > 0
        ? readyStatus.lastConnectedAt
        : (readySince ?? observedAt);
    const readyForMs = observedAt - readySince;
    if (readyForMs >= SLACK_QA_READY_STABILITY_MS) {
      return;
    }
    remainingMs = deadline - observedAt;
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(remainingMs, Math.max(500, SLACK_QA_READY_STABILITY_MS - readyForMs)));
    remainingMs = deadline - Date.now();
  }
  throw new Error(
    `slack account "${accountId}" did not remain ready for ${SLACK_QA_READY_STABILITY_MS}ms`,
  );
}
