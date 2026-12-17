import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import type { QaGatewayChild } from "../../gateway-child.js";
import { pollDuring, pollUntil } from "../polling.js";
import { waitForLiveQaChannelAccount } from "../shared/live-channel-status.js";
import {
  type SlackChannelReadinessMode,
  SLACK_QA_DEFAULT_READY_TIMEOUT_MS,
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

async function scanSlackChannelAndThread(
  params: SlackScenarioObservationContext & { client: WebClient; threadTs?: string },
  phase: "waiting for" | "settling",
  stopOnChannelMatch: boolean,
) {
  const channelMatch = recordSlackScenarioMessages(
    params,
    await listSlackMessages({
      channelId: params.channelId,
      client: params.client,
      oldestTs: params.sentTs,
    }),
  );
  if (stopOnChannelMatch && channelMatch) {
    return channelMatch;
  }
  try {
    return recordSlackScenarioMessages(
      params,
      await listSlackThreadMessages({
        channelId: params.channelId,
        client: params.client,
        threadTs: params.threadTs ?? params.sentTs,
      }),
    );
  } catch (error) {
    throw new Error(
      `Slack conversations.replies failed while ${phase} ${params.observationScenarioId}: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}

export async function waitForSlackScenarioReply(
  params: SlackScenarioObservationContext & {
    client: WebClient;
    threadTs?: string;
    timeoutMs: number;
  },
) {
  return pollUntil(
    params.timeoutMs,
    1_000,
    async () => {
      const matchedMessage = await scanSlackChannelAndThread(params, "waiting for", true);
      return matchedMessage
        ? { message: matchedMessage, observedAt: new Date().toISOString() }
        : undefined;
    },
    `timed out after ${params.timeoutMs}ms waiting for Slack message`,
  );
}

export async function observeSlackScenarioMessages(
  params: SlackScenarioObservationContext & {
    client: WebClient;
    settleMs: number;
    threadTs?: string;
  },
) {
  await pollDuring(
    params.settleMs,
    1_000,
    async () => {
      await scanSlackChannelAndThread(params, "settling", false);
    },
    true,
  );
}

export async function waitForSlackNoReply(
  params: SlackScenarioObservationContext & { client: WebClient; timeoutMs: number },
) {
  const observedKeys = new Set(
    params.observedMessages.map((message) => `${message.channelId}:${message.ts}`),
  );
  await pollDuring(params.timeoutMs, 1_000, async () => {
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
  });
}

export async function waitForSlackChannelStable(
  gateway: QaGatewayChild,
  accountId: string,
  mode: SlackChannelReadinessMode,
) {
  const startedAt = Date.now();
  const timeoutMs = resolveSlackQaReadyTimeoutMs();
  let readySince: number | undefined;
  while (Date.now() - startedAt < timeoutMs) {
    const readyStatus = await waitForLiveQaChannelAccount({
      gateway,
      channel: "slack",
      accountId,
      timeoutMs: resolveSlackQaReadyTimeoutMs(),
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
    await sleep(Math.max(500, SLACK_QA_READY_STABILITY_MS - readyForMs));
  }
  throw new Error(
    `slack account "${accountId}" did not remain ready for ${SLACK_QA_READY_STABILITY_MS}ms`,
  );
}

function resolveSlackQaReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.OPENCLAW_QA_TRANSPORT_READY_TIMEOUT_MS;
  return parseStrictPositiveInteger(raw) ?? SLACK_QA_DEFAULT_READY_TIMEOUT_MS;
}
