import type { App } from "@slack/bolt";
import {
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  type Block,
  type KnownBlock,
  type WebClient,
} from "@slack/web-api";
import {
  createChannelApprovalNativeRuntimeAdapterAsync,
  type ChannelApprovalCapabilityHandlerContext,
  type ExpiredApprovalView,
  type PendingApprovalView,
  type ResolvedApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildChannelApprovalNativeTargetKey } from "openclaw/plugin-sdk/approval-native-runtime";
import { buildApprovalPresentationFromActionDescriptors } from "openclaw/plugin-sdk/approval-reply-runtime";
import { formatChannelApprovalResolvedLabel } from "openclaw/plugin-sdk/approval-runtime";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { logError } from "openclaw/plugin-sdk/logging-core";
import { inspectTlsCertificateError } from "openclaw/plugin-sdk/provider-http";
import { classifyTransientNetworkErrorCode } from "openclaw/plugin-sdk/retry-runtime";
import { asBoolean, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { chunkTextForOutbound } from "openclaw/plugin-sdk/text-chunking";
import { SLACK_APPROVAL_HEADER_BLOCK_ID } from "./approval-actions.js";
import { runSlackApprovalMessageUpdate } from "./approval-message-updates.js";
import {
  isSlackAnyNativeApprovalClientEnabled,
  shouldHandleSlackNativeApprovalRequest,
} from "./approval-native-gates.js";
import { getSlackListenerWriteClient } from "./client.js";
import { normalizeSlackApproverId } from "./exec-approvals.js";
import {
  SLACK_EDIT_TEXT_MAX_BYTES,
  SLACK_MESSAGE_TEXT_HARD_LIMIT,
  SLACK_TEXT_LIMIT,
} from "./limits.js";
import { buildSlackLiteralText } from "./literal-text.js";
import { resolveSlackReplyBlocks } from "./reply-blocks.js";
import { sendMessageSlack } from "./send.js";
import { setSlackSessionStatus } from "./session-status.js";
import { parseSlackTarget } from "./target-parsing.js";
import { truncateSlackText, truncateSlackTextByUtf8Bytes } from "./truncate.js";

function isDefinitelyRejectedApprovalSend(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (entry) => [entry.cause, entry.original]).some(
    (entry) => {
      const code = extractErrorCode(entry);
      return (
        entry instanceof PlatformMessageNotDispatchedError ||
        entry instanceof WebAPIRateLimitedError ||
        (entry instanceof WebAPIPlatformError &&
          asBoolean(entry.data.ok) === false &&
          !["internal_error", "fatal_error"].includes(entry.data.error)) ||
        (entry instanceof WebAPIHTTPError &&
          entry.statusCode >= 400 &&
          entry.statusCode < 500 &&
          entry.statusCode !== 408) ||
        classifyTransientNetworkErrorCode(code) === "pre-connect" ||
        code === "EHOSTUNREACH" ||
        code === "UND_ERR_DNS_RESOLVE_FAILED" ||
        Boolean(inspectTlsCertificateError(entry)?.code)
      );
    },
  );
}

type SlackBlock = Block | KnownBlock;
type SlackPendingApproval = {
  channelId: string;
  messageTs: string;
  threadTs?: string;
  teamId?: string;
};
type SlackApprovalMessage = {
  text: string;
  blocks: SlackBlock[];
};
type SlackPendingDelivery = SlackApprovalMessage & {
  details?: SlackApprovalMessage[];
};
const SLACK_CONTEXT_ELEMENTS_MAX = 10;
const SLACK_TEXT_OBJECT_MAX = 3000;

type SlackApprovalHandlerContext = {
  app: App;
  resolveClient?: (teamId?: string) => WebClient | undefined;
  workspaceTeamId?: string;
  enterprise?: {
    enterpriseId: string;
  };
};

function resolveHandlerContext(params: ChannelApprovalCapabilityHandlerContext): {
  accountId: string;
  context: SlackApprovalHandlerContext;
} | null {
  const context = params.context as SlackApprovalHandlerContext | undefined;
  const accountId = normalizeOptionalString(params.accountId) ?? "";
  if (!context?.app || !accountId) {
    return null;
  }
  return { accountId, context };
}

function formatSlackApprover(resolvedBy?: string | null): string | null {
  const normalized = resolvedBy ? normalizeSlackApproverId(resolvedBy) : undefined;
  if (normalized) {
    return normalized;
  }
  const trimmed = normalizeOptionalString(resolvedBy);
  return trimmed ? trimmed : null;
}

function buildSlackMetadataContextBlock(lines: readonly string[]): SlackBlock | undefined {
  const visibleLineCount =
    lines.length > SLACK_CONTEXT_ELEMENTS_MAX ? SLACK_CONTEXT_ELEMENTS_MAX - 1 : lines.length;
  const elements = lines.slice(0, visibleLineCount).map((line) => ({
    type: "plain_text" as const,
    emoji: false,
    text: truncateSlackText(line, SLACK_TEXT_OBJECT_MAX, "preserve"),
  }));
  if (lines.length > SLACK_CONTEXT_ELEMENTS_MAX) {
    elements.push({
      type: "plain_text",
      emoji: false,
      text: `…+${lines.length - visibleLineCount} more`,
    });
  }
  return elements.length > 0 ? { type: "context", elements } : undefined;
}

type SlackApprovalRenderInput =
  | { phase: "pending"; view: PendingApprovalView }
  | { phase: "resolved"; view: ResolvedApprovalView }
  | { phase: "expired"; view: ExpiredApprovalView };

function buildSlackApprovalSection(text: string, blockId?: string): SlackBlock {
  return {
    type: "section",
    ...(blockId ? { block_id: blockId } : {}),
    text: { type: "plain_text", text, emoji: false },
  };
}

function buildSlackApprovalPayload(input: SlackApprovalRenderInput): SlackPendingDelivery {
  const { phase, view } = input;
  const isPlugin = view.approvalKind === "plugin";
  const isSystemAgent = view.approvalKind === "system-agent";
  const approvalName = isPlugin ? "Plugin" : isSystemAgent ? "OpenClaw change" : "Exec";
  let heading: string;
  let description: string;
  if (phase === "pending") {
    heading = `${approvalName} approval required`;
    description =
      view.approvalKind === "plugin"
        ? (normalizeOptionalString(view.description) ?? "A plugin action needs your approval.")
        : isSystemAgent
          ? "An OpenClaw change needs your approval."
          : "A command needs your approval.";
  } else if (phase === "resolved") {
    const decisionLabel = formatChannelApprovalResolvedLabel(view);
    heading = `${approvalName} approval: ${decisionLabel}`;
    const resolvedBy = formatSlackApprover(view.resolvedBy);
    description = resolvedBy ? `Resolved by ${resolvedBy}.` : "Resolved.";
  } else {
    heading = `${approvalName} approval expired`;
    description = "This approval request expired before it was resolved.";
  }

  const metadata =
    isPlugin || phase === "pending"
      ? [{ label: "Approval ID", value: view.approvalId }, ...view.metadata]
      : view.metadata;
  const bodyLabel = isPlugin ? "Request" : isSystemAgent ? "Change" : "Command";
  const bodyText = isPlugin ? view.title : view.commandText;
  const includeMetadata = isPlugin || phase === "pending";
  const metadataLines = includeMetadata
    ? metadata.map(({ label, value }) => `${label}: ${value}`)
    : [];
  const text = [
    heading,
    description,
    "",
    bodyLabel,
    bodyText,
    ...metadataLines,
    ...(phase === "pending" && view.actions.length
      ? ["", view.actions.map((action) => action.label).join(", ")]
      : []),
  ].join("\n");

  const headerDescription =
    isPlugin && phase === "pending"
      ? truncateSlackText(description, 2600, "preserve")
      : description;
  const blocks: SlackBlock[] = [
    buildSlackApprovalSection(
      `${heading}\n${headerDescription}`,
      phase === "pending" ? SLACK_APPROVAL_HEADER_BLOCK_ID : undefined,
    ),
    ...(phase === "pending" && view.approvalKind === "exec"
      ? chunkTextForOutbound(`${bodyLabel}\n${bodyText}`, SLACK_TEXT_OBJECT_MAX, {
          preserveWhitespace: true,
        }).map((part) => buildSlackApprovalSection(part))
      : [
          buildSlackApprovalSection(
            `${bodyLabel}\n${truncateSlackText(bodyText, 2600, "preserve")}`,
          ),
        ]),
  ];
  const metadataBlock = buildSlackMetadataContextBlock(metadataLines);
  if (metadataBlock) {
    blocks.push(metadataBlock);
  }
  if (phase === "pending") {
    blocks.push(
      ...(resolveSlackReplyBlocks({
        text: "",
        presentation: buildApprovalPresentationFromActionDescriptors(view.actions),
      }) ?? []),
    );
  }
  if (
    phase === "pending" &&
    view.approvalKind === "exec" &&
    buildSlackLiteralText(text, []).text.length > SLACK_MESSAGE_TEXT_HARD_LIMIT
  ) {
    const detailHeader = (part: number, total: number) =>
      `Exec approval detail ${part}/${total}\nApproval ID: ${view.approvalId}\n`;
    // Reserve the exact ID and the widest possible part labels before chunking.
    // Slack's literal escape expands one source character to at most five.
    const widestHeader = detailHeader(text.length, text.length);
    const chunkLimit = Math.min(
      SLACK_TEXT_LIMIT,
      Math.floor(
        (SLACK_MESSAGE_TEXT_HARD_LIMIT - buildSlackLiteralText(widestHeader, []).text.length) / 5,
      ),
    );
    if (chunkLimit < 2) {
      throw new Error("Slack cannot display this approval ID within its message limits");
    }
    const parts = chunkTextForOutbound(text, chunkLimit, { preserveWhitespace: true });
    const details = parts.map((part, index): SlackApprovalMessage => {
      const detailText = detailHeader(index + 1, parts.length) + part;
      return {
        text: detailText,
        blocks: chunkTextForOutbound(detailText, SLACK_TEXT_OBJECT_MAX, {
          preserveWhitespace: true,
        }).map((section) => buildSlackApprovalSection(section)),
      };
    });
    const decisionText = [
      heading,
      `Review all ${parts.length} preceding detail messages for approval ${view.approvalId} before deciding.`,
      `Full review: open approve/${encodeURIComponent(view.approvalId)} in the authenticated Control UI.`,
      "",
      view.actions.map((action) => action.label).join(", "),
    ].join("\n");
    if (buildSlackLiteralText(decisionText, []).text.length > SLACK_MESSAGE_TEXT_HARD_LIMIT) {
      throw new Error("Slack cannot display this approval decision within its message limits");
    }
    return {
      text: decisionText,
      blocks: [
        ...chunkTextForOutbound(decisionText, SLACK_TEXT_OBJECT_MAX, {
          preserveWhitespace: true,
        }).map((section, index) =>
          buildSlackApprovalSection(
            section,
            index === 0 ? SLACK_APPROVAL_HEADER_BLOCK_ID : undefined,
          ),
        ),
        ...blocks.filter((block) => block.type === "actions"),
      ],
      details,
    };
  }
  return { text, blocks };
}

export const slackApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  SlackPendingDelivery,
  { to: string; threadTs?: string; teamId?: string },
  SlackPendingApproval,
  never,
  SlackPendingDelivery
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: (params) => {
      const resolved = resolveHandlerContext(params);
      return resolved
        ? isSlackAnyNativeApprovalClientEnabled({
            cfg: params.cfg,
            accountId: resolved.accountId,
          })
        : false;
    },
    shouldHandle: async (params) => {
      const resolved = resolveHandlerContext(params);
      if (!resolved) {
        return false;
      }
      return shouldHandleSlackNativeApprovalRequest({
        cfg: params.cfg,
        accountId: resolved.accountId,
        approvalKind: params.approvalKind,
        request: params.request,
      });
    },
  },
  presentation: {
    buildPendingPayload: ({ view }) => buildSlackApprovalPayload({ phase: "pending", view }),
    buildResolvedResult: ({ view }) => ({
      kind: "update",
      payload: buildSlackApprovalPayload({ phase: "resolved", view }),
    }),
    buildExpiredResult: ({ view }) => ({
      kind: "update",
      payload: buildSlackApprovalPayload({ phase: "expired", view }),
    }),
  },
  transport: {
    prepareTarget: ({ plannedTarget }) => {
      const parsed = parseSlackTarget(plannedTarget.target.to, {
        defaultKind: "channel",
      });
      if (!parsed) {
        throw new Error("Slack approval delivery target is missing");
      }
      return {
        dedupeKey: buildChannelApprovalNativeTargetKey(plannedTarget.target),
        target: {
          to: `${parsed.kind}:${parsed.id}`,
          threadTs:
            plannedTarget.target.threadId != null
              ? String(plannedTarget.target.threadId)
              : undefined,
          teamId: parsed.teamId,
        },
      };
    },
    deliverPending: async ({
      cfg,
      accountId,
      context,
      preparedTarget,
      pendingPayload,
      onDeliveryUncertain,
    }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return null;
      }
      const client = resolveApprovalClient(resolved.context, preparedTarget.teamId);
      const to = await resolveApprovalChannel(client, preparedTarget.to, preparedTarget.teamId);
      const eventScope = preparedTarget.teamId
        ? {
            teamId: preparedTarget.teamId,
            client,
            writeClient: getSlackListenerWriteClient({
              listenerClient: client,
              teamId: preparedTarget.teamId,
              clientOptions: resolved.context.app.webClientOptions,
            }),
          }
        : undefined;
      const send = (payload: SlackApprovalMessage, onUncertain?: () => void) => {
        let dispatched = false;
        return sendMessageSlack(to, payload.text, {
          cfg,
          accountId: resolved.accountId,
          threadTs: preparedTarget.threadTs,
          blocks: payload.blocks,
          literalText: true,
          authoredTextPlacement: "blocks",
          eventScope,
          onPlatformSendDispatch: async () => {
            dispatched = true;
          },
        }).catch((error: unknown) => {
          if (dispatched && !isDefinitelyRejectedApprovalSend(error)) {
            onUncertain?.();
          }
          throw error;
        });
      };
      for (const detail of pendingPayload.details ?? []) {
        await send(detail);
      }
      const message = await send(pendingPayload, onDeliveryUncertain);
      await setSlackSessionStatus({
        client,
        channelId: message.channelId,
        threadTs: preparedTarget.threadTs,
        status: "suspended",
      });
      return {
        channelId: message.channelId,
        messageTs: message.messageId,
        threadTs: preparedTarget.threadTs,
        teamId: preparedTarget.teamId,
      };
    },
    updateEntry: async ({ cfg, accountId, context, entry, payload, phase }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return;
      }
      const client = resolveApprovalClient(resolved.context, entry.teamId);
      const { channelId, messageTs } = entry;
      const { text, blocks } = payload;
      const literal = buildSlackLiteralText(text, blocks);
      try {
        await runSlackApprovalMessageUpdate(
          { accountId: resolved.accountId, channelId, messageTs },
          () =>
            client.chat.update({
              channel: channelId,
              ts: messageTs,
              // chat.update uses parse=full to disable mrkdwn in its fallback.
              parse: "full",
              link_names: false,
              // Do not display a partial &amp;, &lt;, or &gt; at the byte boundary.
              text: truncateSlackTextByUtf8Bytes(literal.text, SLACK_EDIT_TEXT_MAX_BYTES).replace(
                /&[a-z]{0,3}…$/u,
                "…",
              ),
              blocks,
            }),
        );
      } catch (err) {
        logError(`slack approvals: failed to update message: ${String(err)}`);
      }
      await setSlackSessionStatus({
        client,
        channelId: entry.channelId,
        threadTs: entry.threadTs,
        status: phase === "resolved" ? "processing" : "active",
      });
    },
  },
  observe: {
    onDeliveryError: ({ error, request }) => {
      logError(`slack approvals: failed to deliver approval ${request.id}: ${String(error)}`);
    },
  },
});

function resolveApprovalClient(context: SlackApprovalHandlerContext, teamId?: string): WebClient {
  if (!teamId) {
    return context.app.client;
  }
  if (!context.enterprise) {
    if (
      !context.workspaceTeamId ||
      context.workspaceTeamId.toUpperCase() !== teamId.toUpperCase()
    ) {
      throw new Error("Slack approval workspace does not match the authenticated installation");
    }
    return context.app.client;
  }
  const client = context.resolveClient?.(teamId);
  if (!client) {
    throw new Error("Slack Enterprise Grid approval client is unavailable");
  }
  return client;
}

async function resolveApprovalChannel(client: WebClient, target: string, teamId?: string) {
  if (!teamId) {
    return target;
  }
  const parsed = parseSlackTarget(target, { defaultKind: "channel" });
  if (!parsed) {
    throw new Error("Slack approval delivery target is missing");
  }
  if (parsed.kind === "channel") {
    return `channel:${parsed.id}`;
  }
  const opened = await client.conversations.open({ users: parsed.id, return_im: true });
  const channelId = normalizeOptionalString(opened.channel?.id);
  if (!channelId) {
    throw new Error("Slack approval DM did not return a channel id");
  }
  return `channel:${channelId}`;
}
