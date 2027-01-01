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
import { loginApprovalDisplay } from "openclaw/plugin-sdk/approval-reaction-runtime";
import {
  buildApprovalPresentationFromActionDescriptors,
  resolveExecApprovalReviewUrl,
  truncateExecApprovalCommand,
} from "openclaw/plugin-sdk/approval-reply-runtime";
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
import {
  decodeSlackApprovalAction,
  slackLoginControls,
  slackLoginKey,
  SLACK_APPROVAL_HEADER_BLOCK_ID,
} from "./approval-actions.js";
import { runSlackApprovalMessageUpdate } from "./approval-message-updates.js";
import {
  isSlackAnyNativeApprovalClientEnabled,
  shouldHandleSlackNativeApprovalRequest,
} from "./approval-native-gates.js";
import { getSlackListenerWriteClient } from "./client.js";
import { normalizeSlackApproverId } from "./exec-approvals.js";
import { SLACK_EDIT_TEXT_MAX_BYTES, SLACK_TEXT_LIMIT } from "./limits.js";
import { escapeSlackMrkdwn } from "./monitor/mrkdwn.js";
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
type SlackPendingDelivery = {
  loginNonce?: string;
  text: string;
  blocks: SlackBlock[];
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

// Slack mrkdwn has no longer fences: any three backticks open or close a code block, and `&`, `<`,
// `>` still form entities and `<…|…>` tokens that show only part of their text. Escape them and
// split backtick runs with a zero-width space so the whole text stays one literal block.
function escapeSlackCodeText(text: string): string {
  return escapeSlackMrkdwn(text).replace(/``(?=`)/g, "``\u200b");
}

function formatSlackApprover(resolvedBy?: string | null): string | null {
  const normalized = resolvedBy ? normalizeSlackApproverId(resolvedBy) : undefined;
  if (normalized) {
    return `<@${normalized}>`;
  }
  const trimmed = normalizeOptionalString(resolvedBy);
  return trimmed ? escapeSlackMrkdwn(trimmed) : null;
}

function buildSlackMetadataContextBlock(
  lines: readonly string[],
  reviewedFields?: PendingApprovalView["metadata"],
): SlackBlock | undefined {
  const visibleLineCount =
    lines.length > SLACK_CONTEXT_ELEMENTS_MAX ? SLACK_CONTEXT_ELEMENTS_MAX - 1 : lines.length;
  const elements = lines.slice(0, visibleLineCount).map((line, index) => {
    const field = reviewedFields?.[index];
    return field?.label === "CWD"
      ? { type: "plain_text" as const, text: `CWD: ${field.value}`, emoji: false }
      : {
          type: "mrkdwn" as const,
          text: truncateSlackText(line, SLACK_TEXT_OBJECT_MAX, "preserve"),
        };
  });
  if (lines.length > SLACK_CONTEXT_ELEMENTS_MAX) {
    elements.push({
      type: "mrkdwn",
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
    text: { type: "mrkdwn", text },
  };
}

const APPROVAL_TEXT_LIMIT = 2600;

function buildSlackApprovalPayload(
  input: SlackApprovalRenderInput,
  cfg?: Parameters<typeof resolveExecApprovalReviewUrl>[0],
): SlackPendingDelivery {
  const { phase, view } = input;
  const isPlugin = view.approvalKind === "plugin";
  const isSystemAgent = view.approvalKind === "system-agent";
  const approvalName = isPlugin ? "Plugin" : isSystemAgent ? "OpenClaw change" : "Exec";
  const login =
    view.approvalKind === "exec" &&
    view.phase === "pending" &&
    view.actions.some(({ action }) => action?.type === "approval" && action.reviewedOperation);
  let heading: string;
  let description: string;
  if (phase === "pending") {
    heading = `*${approvalName} approval required*`;
    description =
      view.approvalKind === "plugin"
        ? escapeSlackMrkdwn(
            normalizeOptionalString(view.description) ?? "A plugin action needs your approval.",
          )
        : isSystemAgent
          ? "An OpenClaw change needs your approval."
          : login && view.warningText
            ? escapeSlackMrkdwn(view.warningText).replace(
                "\n\nAlways allow ",
                "\n\n*Always allow* ",
              )
            : view.description || "A command needs your approval.";
  } else if (phase === "resolved") {
    const decisionLabel = formatChannelApprovalResolvedLabel(view);
    heading = `*${approvalName} approval: ${decisionLabel}*`;
    const resolvedBy = formatSlackApprover(view.resolvedBy);
    description = resolvedBy ? `Resolved by ${resolvedBy}.` : "Resolved.";
  } else {
    heading = `*${approvalName} approval expired*`;
    description = "This approval request expired before it was resolved.";
  }

  const metadata = isPlugin
    ? [{ label: "Approval ID", value: view.approvalId }, ...view.metadata]
    : view.metadata;
  const bodyLabel = isPlugin ? "*Request*" : isSystemAgent ? "*Change*" : "*Command*";
  const bodyText = isPlugin ? view.title : view.commandText;
  const escapeBody = isPlugin ? escapeSlackMrkdwn : escapeSlackCodeText;
  const renderBody = (escaped: string) => (isPlugin ? escaped : `\`\`\`\n${escaped}\n\`\`\``);
  const includeMetadata = isPlugin || phase === "pending";
  const formatMetadata = (fields: typeof metadata) =>
    fields.map(({ label, value }) => `*${label}:* ${escapeSlackMrkdwn(value)}`);
  let metadataLines = includeMetadata ? formatMetadata(metadata) : [];
  const truncateBody = (max: number) =>
    phase === "pending" && !isPlugin
      ? truncateExecApprovalCommand(bodyText, max)
      : truncateSlackText(bodyText, max, "preserve");
  // Escaping lengthens the text; shorten the cut until the escaped body fits `max`.
  const escapeBodyWithin = (max: number) => {
    let cut = truncateBody(max);
    let escaped = escapeBody(cut);
    while (escaped.length > max) {
      cut = truncateBody(Math.floor((cut.length * max) / escaped.length));
      escaped = escapeBody(cut);
    }
    return { cut, escaped };
  };
  const { cut: bodyCut, escaped: bodyPreview } = escapeBodyWithin(APPROVAL_TEXT_LIMIT);
  let incomplete =
    login &&
    (bodyCut !== bodyText ||
      description.length > APPROVAL_TEXT_LIMIT ||
      metadataLines.length > SLACK_CONTEXT_ELEMENTS_MAX ||
      metadataLines.some((line) => line.length > SLACK_TEXT_OBJECT_MAX));
  const display = view.phase === "pending" ? loginApprovalDisplay(view, incomplete) : undefined;
  if (display && !display.offersAlways) {
    description = escapeSlackMrkdwn(display.warningText);
    incomplete ||= description.length > APPROVAL_TEXT_LIMIT;
    metadataLines = formatMetadata(display.metadata);
  }
  if (incomplete) {
    const recovery = "Review the full request in OpenClaw to approve.";
    description = display
      ? `${description.length + recovery.length + 1 <= APPROVAL_TEXT_LIMIT ? description : display.startup}\n${recovery}`
      : recovery;
  }
  const loginNonce = login && !incomplete ? slackLoginControls.createToken() : undefined;
  const textBeforeBody = [heading, description, "", bodyLabel].join("\n");
  // Slack keeps the first SLACK_TEXT_LIMIT characters of the message text; fit the body there.
  const fallbackBody = escapeBodyWithin(
    Math.max(0, SLACK_TEXT_LIMIT - textBeforeBody.length - "\n```\n\n```".length),
  ).escaped;
  const text = [textBeforeBody, renderBody(fallbackBody), ...metadataLines].join("\n");

  const headerDescription =
    isPlugin && phase === "pending"
      ? truncateSlackText(description, APPROVAL_TEXT_LIMIT, "preserve")
      : description;
  const blocks: SlackBlock[] = [
    buildSlackApprovalSection(
      `${heading}\n${headerDescription}`,
      phase === "pending" ? SLACK_APPROVAL_HEADER_BLOCK_ID : undefined,
    ),
    buildSlackApprovalSection(`${bodyLabel}\n${renderBody(bodyPreview)}`),
  ];
  const metadataBlock = buildSlackMetadataContextBlock(
    metadataLines,
    loginNonce ? metadata : undefined,
  );
  if (metadataBlock) {
    blocks.push(metadataBlock);
  }
  if (phase === "pending") {
    const reviewUrl =
      cfg && !isPlugin && (bodyCut !== bodyText || incomplete)
        ? resolveExecApprovalReviewUrl(cfg, view.approvalId)
        : undefined;
    if (reviewUrl) {
      blocks.push(buildSlackApprovalSection(`<${reviewUrl}|Review in OpenClaw>`));
    }
    const actions = incomplete ? view.actions.filter((a) => a.decision === "deny") : view.actions;
    const controls =
      resolveSlackReplyBlocks({
        text: "",
        presentation: buildApprovalPresentationFromActionDescriptors(actions),
      }) ?? [];
    if (loginNonce) {
      for (const block of controls) {
        if (block.type !== "actions" || !("elements" in block)) {
          continue;
        }
        for (const element of block.elements) {
          if (element.type !== "button") {
            continue;
          }
          const action = decodeSlackApprovalAction(element.value);
          if (action && action.decision !== "deny") {
            element.value = `openclaw:approval:login:${action.decision}:${loginNonce}`;
          }
        }
      }
    }
    blocks.push(...controls);
  }
  return { text, blocks, ...(loginNonce ? { loginNonce } : {}) };
}

export const slackApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  SlackPendingDelivery,
  { to: string; threadTs?: string; teamId?: string },
  SlackPendingApproval,
  string[],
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
    buildPendingPayload: ({ cfg, view }) =>
      buildSlackApprovalPayload({ phase: "pending", view }, cfg),
    buildResolvedResult: ({ view }) => ({
      kind: "update",
      payload: buildSlackApprovalPayload({ phase: "resolved", view }),
    }),
    buildExpiredResult: ({ view }) => ({
      kind: "update",
      payload: buildSlackApprovalPayload({ phase: "expired", view }),
    }),
  },
  interactions: {
    bindPending: ({ entry, accountId, request, view, pendingPayload }) => {
      const nonce = pendingPayload.loginNonce;
      if (
        !nonce ||
        !accountId ||
        !entry.channelId ||
        !entry.messageTs ||
        view.approvalKind !== "exec" ||
        request.id !== view.approvalId
      ) {
        return null;
      }
      const tokens: string[] = [];
      for (const { action } of view.actions) {
        if (
          action?.type !== "approval" ||
          !action.reviewedOperation ||
          action.decision === "deny"
        ) {
          continue;
        }
        const token = slackLoginKey(
          nonce,
          accountId,
          entry.channelId,
          entry.messageTs,
          action.decision,
        );
        if (
          slackLoginControls.register({
            token,
            approvalId: view.approvalId,
            expiresAtMs: view.expiresAtMs,
          })
        ) {
          tokens.push(token);
        }
      }
      return tokens;
    },
    unbindPending: ({ binding }) => slackLoginControls.unregister(binding),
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
      let dispatched = false;
      const message = await sendMessageSlack(to, pendingPayload.text, {
        cfg,
        accountId: resolved.accountId,
        threadTs: preparedTarget.threadTs,
        blocks: pendingPayload.blocks,
        eventScope,
        onPlatformSendDispatch: async () => {
          dispatched = true;
        },
      }).catch((error: unknown) => {
        if (dispatched && !isDefinitelyRejectedApprovalSend(error)) {
          onDeliveryUncertain?.();
        }
        throw error;
      });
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
      try {
        await runSlackApprovalMessageUpdate(
          { accountId: resolved.accountId, channelId, messageTs },
          () =>
            client.chat.update({
              channel: channelId,
              ts: messageTs,
              text: truncateSlackTextByUtf8Bytes(text, SLACK_EDIT_TEXT_MAX_BYTES),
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
