import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { ChannelsStatusResult } from "../../packages/gateway-protocol/src/schema/channels.js";
import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { CHANNEL_MESSAGE_ACTION_NAMES } from "../channels/plugins/message-action-names.js";
import { resolveCommandConfigWithSecrets } from "../cli/command-config-resolution.js";
import { formatCliCommand } from "../cli/command-format.js";
import { getScopedChannelsCommandSecretTargets } from "../cli/command-secret-targets.js";
import { formatCliJsonFailure } from "../cli/failure-output.js";
import type { OwnerRequest } from "../cli/local-state-owner.js";
import { resolveMessageSecretScope } from "../cli/message-secret-scope.js";
import { createOutboundSendDeps, type CliDeps } from "../cli/outbound-send-deps.js";
import { withProgress } from "../cli/progress.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.js";
import { LOCAL_HOST } from "../gateway/operator-admission.js";
import type { OutboundSendDeps } from "../infra/outbound/deliver.js";
import {
  resolveMessageBroadcastAccountPlan,
  validateExplicitMessageAccountSelection,
} from "../infra/outbound/message-account-selection.js";
import {
  resolveMessageActionMessageId,
  resolveMessageActionOutcome,
  type MessageActionResult,
} from "../infra/outbound/message-action-contracts.js";
import {
  projectGatewayQueuedDeliveryResult,
  projectMessageActionPartialDelivery,
} from "../infra/outbound/message-action-execution.js";
import { runMessageAction } from "../infra/outbound/message-action-runner.js";
import { resolveGatewayIdempotencyKey } from "../infra/outbound/message-gateway-options.js";
import type { MessageSendResult } from "../infra/outbound/message.js";
import { resolveLocalMediaPath } from "../media/local-media-path.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { prepareTemplateInstallSchemaVersions } from "../templates/provenance-runtime-read.js";
import { collectTemplateToolPolicyCandidates } from "../templates/tool-policy-candidates.js";
import { prepareCapturedTemplateToolPolicyConsent } from "../templates/tool-policy-runtime.js";
import { resolveUserPath } from "../utils.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";

export type MessageSendOwner =
  | { config: OpenClawConfig; requestOwner: OwnerRequest; allowedChannels?: readonly string[] }
  | { assertCurrent: () => void; signal: AbortSignal; localGatewayAbsent?: true };

function resolveMessageCommandAgentId(cfg: OpenClawConfig) {
  return resolveAmbientOwnerAgentId(cfg, undefined, {
    surface: "message CLI",
    hint: `Run ${formatCliCommand("openclaw config set agents.defaults.systemAgent.agentId <id>")} with a configured agent ID.`,
  });
}

async function resolveGatewaySendChannel(requestOwner: OwnerRequest) {
  const { channelAccounts } = await requestOwner<ChannelsStatusResult>("channels.status", {});
  const channels = Object.entries(channelAccounts).flatMap(([channel, accounts]) =>
    accounts.some((account) => account.configured && account.enabled !== false) ? [channel] : [],
  );
  const [channel] = channels;
  if (channels.length === 1 && channel) {
    return channel;
  }
  throw new Error(
    channels.length
      ? `Channel is required when multiple channels are configured: ${channels.join(", ")}. Pass --channel <channel> to choose one.`
      : "Channel is required (no configured channels detected). Run openclaw channels add to configure one.",
  );
}

type QueuedSend = {
  kind: "queued";
  channel: string | undefined;
  payload: NonNullable<ReturnType<typeof projectGatewayQueuedDeliveryResult>>;
};

async function runOwnedGatewaySend(
  opts: Record<string, unknown>,
  owner: Extract<MessageSendOwner, { requestOwner: OwnerRequest }>,
): Promise<Extract<MessageActionResult, { kind: "send" }> | QueuedSend> {
  const { config, requestOwner } = owner;
  const agentId = resolveMessageCommandAgentId(config);
  const { channel: scopedChannel } = resolveMessageSecretScope(opts);
  const accountId = normalizeOptionalString(opts.accountId);
  const requestedChannel = normalizeOptionalString(opts.channel);
  const channel =
    (requestedChannel
      ? (normalizeMessageChannel(requestedChannel) ?? requestedChannel)
      : scopedChannel) ?? (await resolveGatewaySendChannel(requestOwner));
  if (owner.allowedChannels && !owner.allowedChannels.includes(channel)) {
    throw new Error(
      "Channel is required. The Gateway selected a different channel. Pass --channel <channel> to choose one.",
    );
  }
  const to = normalizeOptionalString(opts.target) ?? "";
  const mediaUrls = Array.isArray(opts.mediaUrls)
    ? opts.mediaUrls.map((source: unknown) =>
        typeof source === "string"
          ? (resolveLocalMediaPath(source) ??
            (/^[a-z][a-z\d+.-]*:/i.test(source) ? source : resolveUserPath(source)))
          : source,
      )
    : opts.mediaUrls;
  let payload: unknown;
  try {
    payload = await requestOwner("message.action", {
      channel,
      action: "send",
      params: { ...opts, accountId, mediaUrls },
      accountId,
      agentId,
      conversationReadOrigin: "direct-operator",
      idempotencyKey: await resolveGatewayIdempotencyKey(),
    });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    const queued = projectGatewayQueuedDeliveryResult(cause);
    if (queued) {
      return { kind: "queued", channel, payload: queued };
    }
    const partial = projectMessageActionPartialDelivery(cause);
    if (!partial) {
      throw error;
    }
    const delivery = asOptionalRecord(partial.result);
    const firstMessageId = Array.isArray(delivery?.messageIds)
      ? normalizeOptionalString(delivery.messageIds[0])
      : undefined;
    payload = {
      ...partial,
      channel,
      to,
      mediaUrl: null,
      via: "gateway",
      ...(firstMessageId ? { messageId: firstMessageId } : {}),
    };
  }
  const receipt = asOptionalRecord(payload);
  let sendResult: MessageSendResult | undefined;
  if (
    (receipt?.via === "direct" || receipt?.via === "gateway") &&
    typeof receipt.channel === "string" &&
    typeof receipt.to === "string" &&
    (receipt.mediaUrl === null || typeof receipt.mediaUrl === "string")
  ) {
    // SAFETY: A core send envelope carries the delivery fields produced by the Gateway handler.
    sendResult = receipt as MessageSendResult;
  }
  return {
    kind: "send",
    action: "send",
    channel: sendResult?.channel ?? channel,
    to: sendResult?.to ?? to,
    accountId,
    handledBy: sendResult ? "core" : "plugin",
    payload,
    sendResult,
    dryRun: false,
  };
}

export async function messageCommand(
  opts: Record<string, unknown>,
  deps: CliDeps,
  runtime: RuntimeEnv,
  owner?: MessageSendOwner,
) {
  if (owner && "requestOwner" in owner) {
    return await reportMessageCommandResult(opts, "send", runtime, () =>
      runOwnedGatewaySend(opts, owner),
    );
  }
  const rawAction = normalizeOptionalString(opts.action) ?? "";
  const actionInput = rawAction || "send";
  const normalizedActionInput = normalizeLowercaseStringOrEmpty(actionInput);
  const loadedRaw = await captureRuntimeConfigAsyncReader()();
  const scope = resolveMessageSecretScope({
    channel: opts.channel,
    target: opts.target,
    targets: opts.targets,
    accountId: opts.accountId,
  });
  const explicitAccountId = await validateExplicitMessageAccountSelection({
    cfg: loadedRaw,
    channel: scope.channel,
    accountId: opts.accountId,
    checkResolvedAccount: false,
  });
  if (explicitAccountId) {
    scope.accountId = explicitAccountId;
    opts.accountId = explicitAccountId;
  }
  const broadcastAccountPlan =
    normalizedActionInput === "broadcast" && !scope.channel && explicitAccountId
      ? await resolveMessageBroadcastAccountPlan({
          cfg: loadedRaw,
          accountId: explicitAccountId,
        })
      : undefined;
  const scopedTargets = getScopedChannelsCommandSecretTargets({
    config: loadedRaw,
    channel: scope.channel,
    ...(broadcastAccountPlan ? { channels: broadcastAccountPlan.secretChannels } : {}),
    accountId: scope.accountId,
  });
  const { effectiveConfig: cfg } = await resolveCommandConfigWithSecrets({
    config: loadedRaw,
    commandName: "message",
    targetIds: scopedTargets.targetIds,
    ...(scopedTargets.allowedPaths ? { allowedPaths: scopedTargets.allowedPaths } : {}),
    runtime,
    autoEnable: true,
    ...(owner?.localGatewayAbsent ? { localGatewayAbsent: true } : {}),
  });
  const agentId = resolveMessageCommandAgentId(cfg);
  const action = CHANNEL_MESSAGE_ACTION_NAMES.find(
    (name) => normalizeLowercaseStringOrEmpty(name) === normalizedActionInput,
  );
  if (!action) {
    throw new Error(
      `Unknown message action "${actionInput}". Use one of ${CHANNEL_MESSAGE_ACTION_NAMES.join(
        ", ",
      )}. Example: ${formatCliCommand("openclaw message send --channel <channel> --target <id> --text <message>")}.`,
    );
  }
  if (collectTemplateToolPolicyCandidates(cfg).length > 0) {
    (await prepareTemplateInstallSchemaVersions({ artifactPreservingReadOnly: false })).publish();
    prepareCapturedTemplateToolPolicyConsent(cfg, {});
  }
  const outboundDeps: OutboundSendDeps = createOutboundSendDeps(deps);

  const run = async () =>
    await runMessageAction({
      cfg,
      action,
      params: opts,
      deps: outboundDeps,
      agentId,
      senderIsOwner: LOCAL_HOST.grant.owner,
      conversationReadOrigin: "direct-operator",
      broadcastAccountPlan,
      ...(owner
        ? { assertDirectAdapterHandoff: owner.assertCurrent, abortSignal: owner.signal }
        : {}),
      gateway: {
        clientName: GATEWAY_CLIENT_NAMES.CLI,
        mode: GATEWAY_CLIENT_MODES.CLI,
      },
    });

  return await reportMessageCommandResult(opts, action, runtime, run);
}

async function reportMessageCommandResult(
  opts: Record<string, unknown>,
  action: string,
  runtime: RuntimeEnv,
  run: () => Promise<MessageActionResult | QueuedSend>,
) {
  const json = opts.json === true;
  const dryRun = opts.dryRun === true;
  const needsSpinner = !json && !dryRun && (action === "send" || action === "poll");

  let result: MessageActionResult | QueuedSend;
  try {
    result = needsSpinner
      ? await withProgress(
          {
            label: action === "poll" ? "Sending poll..." : "Sending...",
            indeterminate: true,
            enabled: true,
          },
          run,
        )
      : await run();
  } catch (error) {
    const queued = projectGatewayQueuedDeliveryResult(
      error instanceof Error ? (error.cause ?? error) : error,
    );
    if (!queued) {
      throw error;
    }
    result = { kind: "queued", channel: resolveMessageSecretScope(opts).channel, payload: queued };
  }

  if (result.kind === "queued") {
    if (json) {
      writeRuntimeJson(runtime, {
        action,
        channel: result.channel,
        dryRun,
        handledBy: "core",
        payload: result.payload,
      });
    } else {
      runtime.log(result.payload.message);
    }
    return undefined;
  }

  if (json) {
    const messageId = resolveMessageActionMessageId(result.payload);
    const sendResult = result.kind === "send" ? result.sendResult : undefined;
    const outcome = resolveMessageActionOutcome(result);
    writeRuntimeJson(runtime, {
      ...(result.kind === "broadcast"
        ? { ok: outcome.ok }
        : !outcome.ok
          ? {
              ...formatCliJsonFailure(outcome.error),
              ...(sendResult ? { deliveryStatus: sendResult.deliveryStatus } : {}),
              ...(outcome.sentBeforeError ? { sentBeforeError: true } : {}),
            }
          : {}),
      action: result.action,
      channel: result.channel,
      dryRun: result.dryRun,
      handledBy: result.handledBy,
      ...(messageId ? { messageId } : {}),
      payload: result.payload,
    });
    return result;
  }

  const { formatMessageCliText } = await import("./message-format.js");
  const displayLimit = parseStrictPositiveInteger(opts.limit);
  for (const line of formatMessageCliText(result, { displayLimit })) {
    runtime.log(line);
  }
  return result;
}
