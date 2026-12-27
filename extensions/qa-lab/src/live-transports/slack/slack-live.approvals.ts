import { randomUUID } from "node:crypto";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import {
  requestLiveQaApproval,
  resolveLiveQaApprovalDecision,
  waitForLiveQaApprovalDecision,
} from "../shared/live-approval-request.js";
import { assertApprovalDecisionResult } from "../shared/live-approval-result.js";
import { writeSlackApprovalCheckpoint } from "./slack-live.approval-checkpoint.js";
import {
  SLACK_QA_APPROVAL_DECISION_TIMEOUT_MS,
  type SlackQaApprovalDecision,
  type SlackQaApprovalScenarioRun,
  type SlackQaApprovalContext,
  type SlackQaScenarioContext,
  type SlackQaScenarioMetadata,
  type SlackAuthIdentity,
  type SlackQaWebClient as WebClient,
} from "./slack-live.contracts.js";
import {
  listSlackMessages,
  collectSlackBlockText,
  collectSlackActionValues,
  parseSlackNativeApprovalAction,
  hasSlackNativeApprovalActions,
  extractSlackNativeApprovalId,
  isSutSlackMessage,
} from "./slack-live.observations.js";

function resolveApprovalDecisionLabel(decision: SlackQaApprovalDecision) {
  return decision === "allow-once"
    ? "Allowed once"
    : decision === "allow-always"
      ? "Allowed always"
      : "Denied";
}

function resolveApprovalHeading(params: {
  approvalKind: ChannelApprovalKind;
  state: "pending" | "resolved";
  decision?: SlackQaApprovalDecision;
}) {
  if (params.state === "pending") {
    return params.approvalKind === "exec" ? "Exec approval required" : "Plugin approval required";
  }
  const label = resolveApprovalDecisionLabel(params.decision ?? "allow-once");
  return params.approvalKind === "exec" ? `Exec approval: ${label}` : `Plugin approval: ${label}`;
}

type SlackApprovalObservation = {
  approvalKind: ChannelApprovalKind;
  channelId: string;
  client: WebClient;
  decision: SlackQaApprovalDecision;
  oldestTs: string;
  scenarioId: string;
  sutIdentity: SlackAuthIdentity;
  timeoutMs: number;
  token?: string;
  extraTextMatches?: string[];
};

export async function waitForSlackApprovalMessage(
  params: SlackApprovalObservation &
    ({ state: "pending"; approvalId?: string } | { state: "resolved"; messageTs: string }),
) {
  const startedAt = Date.now();
  let lastMatchedWithoutActions = "";
  while (Date.now() - startedAt < params.timeoutMs) {
    const messages = await listSlackMessages(params);
    const candidates =
      params.state === "resolved"
        ? [messages.find((message) => message.ts === params.messageTs)]
        : messages;
    for (const message of candidates) {
      if (!message || !isSutSlackMessage(message, params.sutIdentity)) {
        continue;
      }
      if (params.state === "pending" && !message.ts) {
        continue;
      }
      const text = [message.text ?? "", ...collectSlackBlockText(message.blocks)].join("\n");
      const actionValues = collectSlackActionValues(message.blocks);
      const textMatches =
        text.includes(resolveApprovalHeading(params)) &&
        (!params.token || text.includes(params.token)) &&
        (params.extraTextMatches ?? []).every((match) => text.includes(match));
      const hasActions =
        params.state === "pending"
          ? hasSlackNativeApprovalActions({ ...params, actionValues })
          : actionValues.some((value) => parseSlackNativeApprovalAction(value));
      const matchedScenario = textMatches && (params.state === "pending" || !hasActions);
      if (!matchedScenario) {
        continue;
      }
      if (params.state === "pending" && !hasActions) {
        lastMatchedWithoutActions = `message ${message.ts} matched approval text but did not expose native approval button values`;
        continue;
      }
      return {
        ...(params.state === "pending"
          ? {
              approvalId:
                params.approvalId ??
                extractSlackNativeApprovalId({ actionValues, decision: params.decision }),
            }
          : {}),
        message,
        observedAt: new Date().toISOString(),
      };
    }
    await sleep(1_000);
  }
  const label = params.state === "pending" ? "prompt" : "resolution update";
  throw new Error(
    [
      `timed out after ${params.timeoutMs}ms waiting for Slack ${params.approvalKind} approval ${label}`,
      lastMatchedWithoutActions,
    ]
      .filter(Boolean)
      .join("; "),
  );
}

export async function runSlackApprovalScenario(params: {
  channelId: string;
  context: SlackQaApprovalContext;
  run: SlackQaApprovalScenarioRun;
  scenario: SlackQaScenarioMetadata;
  sutAccountId: string;
}) {
  const requestStartedAt = new Date();
  const oldestTs = ((requestStartedAt.getTime() - 5_000) / 1_000).toFixed(6);
  const requestedApprovalId =
    params.run.approvalKind === "exec"
      ? `slack-qa-exec-${randomUUID()}`
      : `slack-qa-plugin-${randomUUID()}`;
  const approvalId = await requestLiveQaApproval({
    approvalId: requestedApprovalId,
    approvalKind: params.run.approvalKind,
    channel: "slack",
    cfg: params.context.cfg,
    gateway: params.context.gateway,
    timeoutMs: SLACK_QA_APPROVAL_DECISION_TIMEOUT_MS,
    token: params.run.token,
    turnSourceTo: `channel:${params.channelId}`,
    sutAccountId: params.sutAccountId,
  });
  const observation = {
    approvalKind: params.run.approvalKind,
    channelId: params.channelId,
    client: params.context.sutReadClient,
    decision: params.run.decision,
    oldestTs,
    scenarioId: params.scenario.id,
    sutIdentity: params.context.sutIdentity,
    timeoutMs: params.scenario.timeoutMs,
    token: params.run.token,
  };
  const pending = await waitForSlackApprovalMessage({
    ...observation,
    state: "pending",
    approvalId,
  });
  return completeSlackApprovalScenario({
    approvalId,
    cfg: params.context.cfg,
    gateway: params.context.gateway,
    observation,
    pending,
    requestStartedAt,
    verifyDecision: async () => {
      assertApprovalDecisionResult({
        decision: params.run.decision,
        result: await waitForLiveQaApprovalDecision({
          approvalId,
          gateway: params.context.gateway,
          kind: params.run.approvalKind,
          timeoutMs: resolveTimeoutMs(
            "plugin.qa-lab.slack.approval-decision-rpc",
            35_000,
            params.context.cfg,
          ),
        }),
      });
    },
  });
}

export async function completeSlackApprovalScenario(params: {
  cfg?: SlackQaApprovalContext["cfg"];
  approvalId: string;
  gateway: Pick<SlackQaScenarioContext["gateway"], "call">;
  observation: SlackApprovalObservation;
  pending: Awaited<ReturnType<typeof waitForSlackApprovalMessage>>;
  requestStartedAt: Date;
  verifyDecision: () => Promise<void>;
}) {
  const { approvalId, gateway, observation, pending, requestStartedAt } = params;
  const checkpoint = {
    approvalId,
    cfg: params.cfg,
    approvalKind: observation.approvalKind,
    channelId: observation.channelId,
    scenarioId: observation.scenarioId,
  };
  await writeSlackApprovalCheckpoint({
    ...checkpoint,
    message: pending.message,
    observedAt: pending.observedAt,
    state: "pending",
  });
  await resolveLiveQaApprovalDecision({
    approvalId,
    gateway,
    decision: observation.decision,
    kind: observation.approvalKind,
    timeoutMs: resolveTimeoutMs("plugin.qa-lab.slack.approval-decision-rpc", 35_000, params.cfg),
  });
  await params.verifyDecision();
  const resolved = await waitForSlackApprovalMessage({
    ...observation,
    state: "resolved",
    messageTs: pending.message.ts,
  });
  await writeSlackApprovalCheckpoint({
    ...checkpoint,
    decision: observation.decision,
    message: resolved.message,
    observedAt: resolved.observedAt,
    state: "resolved",
  });
  const responseObservedAt = new Date(resolved.observedAt);
  return {
    requestStartedAt,
    responseObservedAt,
    rttMs: responseObservedAt.getTime() - requestStartedAt.getTime(),
  };
}
