import {
  ButtonStyle,
  ComponentType,
  type APIButtonComponent,
  type APIContainerComponent,
} from "discord-api-types/v10";
import {
  createChannelApprovalNativeRuntimeAdapterAsync,
  type ApprovalViewModel,
  type ChannelApprovalCapabilityHandlerContext,
  type PendingApprovalView,
  type ExpiredApprovalView,
  type ResolvedApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { loginApprovalDisplay } from "openclaw/plugin-sdk/approval-reaction-runtime";
import {
  resolveExecApprovalReviewUrl,
  truncateExecApprovalCommand,
  type ExecApprovalActionDescriptor,
} from "openclaw/plugin-sdk/approval-reply-runtime";
import { formatChannelApprovalResolvedLabel } from "openclaw/plugin-sdk/approval-runtime";
import type { DiscordExecApprovalConfig } from "openclaw/plugin-sdk/config-contracts";
import { logDebug, logError } from "openclaw/plugin-sdk/logging-core";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findGraphemeChunkEnd } from "openclaw/plugin-sdk/text-grapheme";
import {
  discordLoginControls,
  discordLoginKey,
  buildExecApprovalCustomId,
  DISCORD_APPROVAL_DECISIONS,
} from "./approval-custom-id.js";
import {
  DISCORD_APPROVAL_ALLOWED_MENTIONS,
  formatDiscordApprovalDisplayValue,
} from "./approval-message-safety.js";
import { discordApprovalMessageUpdates } from "./approval-message-updates.js";
import { shouldHandleDiscordApprovalRequest } from "./approval-shared.js";
import { isDiscordExecApprovalClientEnabled } from "./exec-approvals.js";
import {
  createChannelMessage,
  deleteChannelMessage,
  editChannelMessage,
} from "./internal/api.messages.js";
import { createUserDmChannel } from "./internal/api.users.js";
import { colorToNumber } from "./internal/components.base.js";
import { serializePayload, type MessagePayloadObject } from "./internal/payload.js";
import {
  createDiscordClient,
  createDiscordMessageNonce,
  stripUndefinedFields,
} from "./send.shared.js";
import { parseDiscordTarget } from "./target-parsing.js";

export { buildExecApprovalCustomId };

type PendingApproval = {
  discordMessageId: string;
  discordChannelId: string;
};
type DiscordPendingDelivery = {
  loginNonce?: string;
  body: ReturnType<typeof stripUndefinedFields>;
};
type PreparedDeliveryTarget = {
  discordChannelId: string;
  recipientUserId?: string;
};

type DiscordApprovalHandlerContext = {
  token: string;
  config: DiscordExecApprovalConfig;
};

function resolveHandlerContext(params: ChannelApprovalCapabilityHandlerContext): {
  accountId: string;
  context: DiscordApprovalHandlerContext;
} | null {
  const context = params.context as DiscordApprovalHandlerContext | undefined;
  const accountId = normalizeOptionalString(params.accountId) ?? "";
  if (!context?.token || !accountId) {
    return null;
  }
  return { accountId, context };
}

function createApprovalActionButton(
  view: Pick<PendingApprovalView, "approvalId" | "approvalKind">,
  descriptor: ExecApprovalActionDescriptor,
  loginNonce?: string,
): APIButtonComponent {
  return {
    type: ComponentType.Button,
    custom_id: buildExecApprovalCustomId(
      view.approvalId,
      view.approvalKind,
      descriptor.decision,
      loginNonce,
    ),
    label: descriptor.label,
    style:
      descriptor.style === "success"
        ? ButtonStyle.Success
        : descriptor.style === "primary"
          ? ButtonStyle.Primary
          : descriptor.style === "danger"
            ? ButtonStyle.Danger
            : ButtonStyle.Secondary,
  };
}

function buildExecApprovalPayload(container: APIContainerComponent): MessagePayloadObject {
  return { components: [container], allowed_mentions: DISCORD_APPROVAL_ALLOWED_MENTIONS };
}

const PENDING_COMMAND_LIMIT = 1000;
const PENDING_PREVIEW_LIMIT = 500;

function formatCommandPreview(commandText: string, maxChars: number, keepTail = false): string {
  let preview = commandText;
  if (keepTail) {
    preview = truncateExecApprovalCommand(commandText, maxChars);
  } else if (commandText.length > maxChars) {
    const end = findGraphemeChunkEnd(commandText, 0, maxChars, maxChars, false);
    preview = `${commandText.slice(0, end)}...`;
  }
  return preview.replace(/`/g, "\u200b`");
}

function createApprovalContainer(
  view: ApprovalViewModel,
  reviewUrl?: string,
  loginNonce?: string,
): APIContainerComponent {
  const plugin = view.approvalKind === "plugin";
  const systemAgent = view.approvalKind === "system-agent";
  const pending = view.phase === "pending";
  const approvalLabel = plugin ? "Plugin" : systemAgent ? "OpenClaw Change" : "Exec";
  const commandPreview = formatCommandPreview(
    plugin ? view.title : view.commandText,
    plugin ? 700 : pending ? PENDING_COMMAND_LIMIT : 500,
    pending && view.approvalKind === "exec",
  );
  const secondaryText = plugin ? view.description : view.commandPreview;
  const commandSecondaryPreview = secondaryText
    ? formatCommandPreview(
        secondaryText,
        plugin ? 1000 : pending ? PENDING_PREVIEW_LIMIT : 300,
        pending && view.approvalKind === "exec",
      )
    : null;
  const decisionLabel =
    view.phase === "resolved"
      ? formatChannelApprovalResolvedLabel(
          view,
          (decision) => DISCORD_APPROVAL_DECISIONS[decision].label,
        )
      : undefined;
  const title = pending
    ? `${approvalLabel} Approval Required`
    : `${approvalLabel} Approval: ${view.phase === "expired" ? "Expired" : decisionLabel}`;
  const display = pending ? loginApprovalDisplay(view, !loginNonce) : undefined;
  let description = pending
    ? plugin
      ? "A plugin action needs your approval."
      : systemAgent
        ? "An OpenClaw change needs your approval."
        : view.description || "A command needs your approval."
    : view.phase === "expired"
      ? "This approval request has expired."
      : view.resolvedBy
        ? `Resolved by ${formatDiscordApprovalDisplayValue(view.resolvedBy)}`
        : "Resolved";
  if (display) {
    description = display.offersAlways
      ? display.warningText.replace("\n\nAlways allow ", "\n\n**Always allow** ")
      : display.warningText;
    if (!loginNonce && description.length > 1000) {
      description = display.startup;
    }
    if (!loginNonce && view.description && !description.includes(view.description)) {
      description += "\n" + view.description;
    }
  }
  const accentColor =
    view.phase === "expired"
      ? "#99AAB5"
      : view.phase === "resolved"
        ? DISCORD_APPROVAL_DECISIONS[view.decision].color
        : plugin
          ? view.severity === "critical"
            ? "#ED4245"
            : view.severity === "info"
              ? "#5865F2"
              : "#FAA61A"
          : "#FFA500";
  const approvalId = formatDiscordApprovalDisplayValue(view.approvalId);
  const footer = pending
    ? `Expires <t:${Math.max(0, Math.floor(view.expiresAtMs / 1000))}:R> · ID: ${approvalId}`
    : `ID: ${approvalId}`;

  const components: APIContainerComponent["components"] = [
    { type: ComponentType.TextDisplay, content: `## ${title}` },
    { type: ComponentType.TextDisplay, content: description },
    { type: ComponentType.Separator, divider: true, spacing: 1 },
    {
      type: ComponentType.TextDisplay,
      content: `### ${systemAgent ? "Change" : "Command"}\n\`\`\`\n${commandPreview}\n\`\`\``,
    },
  ];
  if (commandSecondaryPreview) {
    components.push({
      type: ComponentType.TextDisplay,
      content: `### Shell Preview\n\`\`\`\n${commandSecondaryPreview}\n\`\`\``,
    });
  }
  const metadata = display?.metadata ?? view.metadata;
  if (metadata.length) {
    components.push({
      type: ComponentType.TextDisplay,
      content: metadata
        .map(({ label, value }) => {
          const text =
            loginNonce && label === "CWD"
              ? formatDiscordApprovalDisplayValue(value, Infinity)
              : value;
          return `- ${label}: ${text}`;
        })
        .join("\n"),
    });
  }
  if (pending) {
    components.push({
      type: ComponentType.ActionRow,
      components: [
        ...view.actions.map((descriptor) =>
          createApprovalActionButton(view, descriptor, loginNonce),
        ),
        ...(reviewUrl
          ? [
              {
                type: ComponentType.Button as const,
                style: ButtonStyle.Link as const,
                label: "Review in OpenClaw",
                url: reviewUrl,
              },
            ]
          : []),
      ],
    });
  }
  components.push(
    { type: ComponentType.Separator, divider: false, spacing: 1 },
    { type: ComponentType.TextDisplay, content: `-# ${footer}` },
  );
  return { type: ComponentType.Container, components, accent_color: colorToNumber(accentColor) };
}

function buildTerminalApprovalResult(
  params: ChannelApprovalCapabilityHandlerContext & {
    view: ResolvedApprovalView | ExpiredApprovalView;
  },
) {
  if (!resolveHandlerContext(params)) {
    return { kind: "delete" } as const;
  }
  return { kind: "update", payload: createApprovalContainer(params.view) } as const;
}

export const discordApprovalNativeRuntime = createChannelApprovalNativeRuntimeAdapterAsync<
  DiscordPendingDelivery,
  PreparedDeliveryTarget,
  PendingApproval,
  string[]
>({
  eventKinds: ["exec", "plugin", "system-agent"],
  availability: {
    isConfigured: (params) => {
      const resolved = resolveHandlerContext(params);
      return resolved
        ? isDiscordExecApprovalClientEnabled({
            cfg: params.cfg,
            accountId: resolved.accountId,
            configOverride: resolved.context.config,
          })
        : false;
    },
    shouldHandle: (params) => {
      const resolved = resolveHandlerContext(params);
      return resolved
        ? shouldHandleDiscordApprovalRequest({
            cfg: params.cfg,
            accountId: resolved.accountId,
            request: params.request,
            configOverride: resolved.context.config,
          })
        : false;
    },
  },
  presentation: {
    buildPendingPayload: ({ cfg, accountId, context, view }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return { body: {} };
      }
      const shortened =
        view.approvalKind === "exec" &&
        (view.commandText.length > PENDING_COMMAND_LIMIT ||
          (view.commandPreview?.length ?? 0) > PENDING_PREVIEW_LIMIT);
      const login =
        view.approvalKind === "exec" &&
        view.actions.some(({ action }) => action?.type === "approval" && action.reviewedOperation);
      const incomplete = login && (shortened || (view.warningText?.length ?? 0) > 1000);
      let loginNonce = login && !incomplete ? discordLoginControls.createToken() : undefined;
      let container = createApprovalContainer(
        view,
        shortened ? resolveExecApprovalReviewUrl(cfg, view.approvalId) : undefined,
        loginNonce,
      );
      if (
        view.approvalKind === "exec" &&
        (incomplete ||
          ((login || loginApprovalDisplay(view)) &&
            container.components.reduce(
              (size, part) =>
                size + (part.type === ComponentType.TextDisplay ? part.content.length : 0),
              0,
            ) > 4000))
      ) {
        loginNonce = undefined;
        container = createApprovalContainer(
          {
            ...view,
            description: "Review the full request in OpenClaw to approve.",
            commandPreview: null,
            metadata: [],
            actions: view.actions.filter((a) => a.decision === "deny"),
          },
          resolveExecApprovalReviewUrl(cfg, view.approvalId),
        );
      }
      return {
        ...(loginNonce ? { loginNonce } : {}),
        body: stripUndefinedFields(serializePayload(buildExecApprovalPayload(container))),
      };
    },
    buildResolvedResult: buildTerminalApprovalResult,
    buildExpiredResult: buildTerminalApprovalResult,
  },
  interactions: {
    bindPending: ({ entry, accountId, request, view, pendingPayload }) => {
      const nonce = pendingPayload.loginNonce;
      if (
        !nonce ||
        !accountId ||
        !entry.discordChannelId ||
        !entry.discordMessageId ||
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
        const token = discordLoginKey(
          nonce,
          accountId,
          entry.discordChannelId,
          entry.discordMessageId,
          action.decision,
        );
        if (
          discordLoginControls.register({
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
    unbindPending: ({ binding }) => discordLoginControls.unregister(binding),
  },
  transport: {
    prepareTarget: async ({ cfg, accountId, context, plannedTarget }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return null;
      }
      if (plannedTarget.surface === "origin") {
        const destinationId =
          typeof plannedTarget.target.threadId === "string" &&
          plannedTarget.target.threadId.trim().length > 0
            ? plannedTarget.target.threadId.trim()
            : plannedTarget.target.to;
        return {
          dedupeKey: destinationId,
          target: {
            discordChannelId: destinationId,
          },
        };
      }
      const { rest, request: discordRequest } = createDiscordClient({
        cfg,
        token: resolved.context.token,
        accountId: resolved.accountId,
      });
      const userId = parseDiscordTarget(plannedTarget.target.to, { defaultKind: "user" })?.id;
      if (!userId) {
        logError(`discord approvals: invalid DM target ${plannedTarget.target.to}`);
        return null;
      }
      const dmChannel = await discordRequest(() => createUserDmChannel(rest, userId), "dm-channel");
      if (!dmChannel?.id) {
        logError(`discord approvals: failed to create DM for user ${userId}`);
        return null;
      }
      return {
        dedupeKey: dmChannel.id,
        target: {
          discordChannelId: dmChannel.id,
          recipientUserId: userId,
        },
      };
    },
    deliverPending: async ({
      cfg,
      accountId,
      context,
      plannedTarget,
      preparedTarget,
      pendingPayload,
    }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return null;
      }
      const { rest, request: discordRequest } = createDiscordClient({
        cfg,
        token: resolved.context.token,
        accountId: resolved.accountId,
      });
      const body = {
        ...pendingPayload.body,
        nonce: createDiscordMessageNonce(),
        enforce_nonce: true,
      };
      const message = await discordRequest(
        () => createChannelMessage(rest, preparedTarget.discordChannelId, { body }),
        plannedTarget.surface === "origin" ? "send-approval-channel" : "send-approval",
        { safety: "nonce-protected-create" },
      );
      if (!message?.id) {
        if (plannedTarget.surface === "origin") {
          logError("discord approvals: failed to send to channel");
        } else if (preparedTarget.recipientUserId) {
          logError(
            `discord approvals: failed to send message to user ${preparedTarget.recipientUserId}`,
          );
        }
        return null;
      }
      return {
        discordMessageId: message.id,
        discordChannelId: preparedTarget.discordChannelId,
      };
    },
    updateEntry: async ({ cfg, accountId, context, entry, payload, phase }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return;
      }
      const container = payload as APIContainerComponent;
      const { token } = resolved.context;
      const { discordChannelId, discordMessageId } = entry;
      const operations =
        phase === "resolved" && resolved.context.config.cleanupAfterResolve
          ? ["delete", "update"]
          : ["update"];
      for (const operation of operations) {
        try {
          const { rest, request: discordRequest } = createDiscordClient({
            cfg,
            token,
            accountId: resolved.accountId,
          });
          let request: () => Promise<unknown>;
          if (operation === "delete") {
            request = () => deleteChannelMessage(rest, discordChannelId, discordMessageId);
          } else {
            const messagePayload = buildExecApprovalPayload(container);
            request = () =>
              editChannelMessage(rest, discordChannelId, discordMessageId, {
                body: stripUndefinedFields(serializePayload(messagePayload)),
              });
          }
          await discordApprovalMessageUpdates.enqueue(discordMessageId, () =>
            discordRequest(request, `${operation}-approval`),
          );
          return;
        } catch (err) {
          logError(`discord approvals: failed to ${operation} message: ${String(err)}`);
        }
      }
    },
  },
  observe: {
    onDuplicateSkipped: ({ preparedTarget, request }) => {
      logDebug(
        `discord approvals: skipping duplicate approval ${request.id} for channel ${preparedTarget.dedupeKey}`,
      );
    },
    onDelivered: ({ plannedTarget, preparedTarget, request }) => {
      if (plannedTarget.surface === "origin") {
        logDebug(
          `discord approvals: sent approval ${request.id} to channel ${preparedTarget.target.discordChannelId}`,
        );
        return;
      }
      logDebug(`discord approvals: sent approval ${request.id} to ${plannedTarget.target.to}`);
    },
    onDeliveryError: ({ error, plannedTarget }) => {
      if (plannedTarget.surface === "origin") {
        logError(`discord approvals: failed to send to channel: ${String(error)}`);
        return;
      }
      logError(`discord approvals: failed to notify ${plannedTarget.target.to}: ${String(error)}`);
    },
  },
});
