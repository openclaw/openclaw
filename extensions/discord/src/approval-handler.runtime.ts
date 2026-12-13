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
import type { ExecApprovalActionDescriptor } from "openclaw/plugin-sdk/approval-reply-runtime";
import { formatChannelApprovalResolvedLabel } from "openclaw/plugin-sdk/approval-runtime";
import type { DiscordExecApprovalConfig } from "openclaw/plugin-sdk/config-contracts";
import { logDebug, logError } from "openclaw/plugin-sdk/logging-core";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { chunkTextForOutbound } from "openclaw/plugin-sdk/text-chunking";
import { findGraphemeChunkEnd } from "openclaw/plugin-sdk/text-grapheme";
import { buildExecApprovalCustomId, DISCORD_APPROVAL_DECISIONS } from "./approval-custom-id.js";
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
import { classifyDiscordDeliveryFailure } from "./retry.js";
import {
  createDiscordClient,
  createDiscordMessageNonce,
  stripUndefinedFields,
} from "./send.shared.js";
import { parseDiscordTarget } from "./target-parsing.js";

export { buildExecApprovalCustomId };

type PendingApproval = {
  discordChannelId: string;
  detailMessageIds?: string[];
} & ({ discordMessageId: string } | { discordMessageId?: undefined; detailMessageIds: string[] });
type DiscordPendingDelivery = {
  body: ReturnType<typeof stripUndefinedFields>;
  detailBodies?: ReturnType<typeof stripUndefinedFields>[];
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

async function deleteApprovalDetailMessages(
  {
    rest,
    request: discordRequest,
  }: Pick<ReturnType<typeof createDiscordClient>, "rest" | "request">,
  channelId: string,
  messageIds: readonly string[],
) {
  for (const messageId of messageIds) {
    try {
      await discordApprovalMessageUpdates.enqueue(messageId, () =>
        discordRequest(
          () => deleteChannelMessage(rest, channelId, messageId),
          "delete-approval-detail",
        ),
      );
    } catch (error) {
      logError(`discord approvals: failed to delete detail message: ${String(error)}`);
    }
  }
}

function createApprovalActionButton(
  view: Pick<PendingApprovalView, "approvalId" | "approvalKind">,
  descriptor: ExecApprovalActionDescriptor,
): APIButtonComponent {
  return {
    type: ComponentType.Button,
    custom_id: buildExecApprovalCustomId(view.approvalId, view.approvalKind, descriptor.decision),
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

function formatCommandPreview(commandText: string, maxChars: number): string {
  const end = findGraphemeChunkEnd(commandText, 0, maxChars, maxChars, false);
  const preview = end < commandText.length ? `${commandText.slice(0, end)}...` : commandText;
  return preview.replace(/`/g, "\u200b`");
}

function formatApprovalCodeSection(label: string, text: string, jsonString = text.includes("```")) {
  // Discord documents triple-backtick blocks, not arbitrary-length fences.
  // JSON unicode escapes keep nested fences inert and the source reversible.
  const content = jsonString ? JSON.stringify(text).replace(/`/g, "\\u0060") : text;
  return `${label}${jsonString ? " (JSON string)" : ""}\n\`\`\`\n${content}\n\`\`\``;
}

function createApprovalContainer(
  view: ApprovalViewModel,
  completeExec = false,
): APIContainerComponent {
  const plugin = view.approvalKind === "plugin";
  const systemAgent = view.approvalKind === "system-agent";
  const pending = view.phase === "pending";
  const approvalLabel = plugin ? "Plugin" : systemAgent ? "OpenClaw Change" : "Exec";
  const commandPreview =
    completeExec && view.approvalKind === "exec"
      ? view.commandText
      : formatCommandPreview(
          plugin ? view.title : view.commandText,
          plugin ? 700 : pending ? 1000 : 500,
        );
  const secondaryText = plugin ? view.description : view.commandPreview;
  const commandSecondaryPreview = secondaryText
    ? completeExec
      ? secondaryText
      : formatCommandPreview(secondaryText, plugin ? 1000 : pending ? 500 : 300)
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
  const description = pending
    ? plugin
      ? "A plugin action needs your approval."
      : systemAgent
        ? "An OpenClaw change needs your approval."
        : "A command needs your approval."
    : view.phase === "expired"
      ? "This approval request has expired."
      : view.resolvedBy
        ? `Resolved by ${formatDiscordApprovalDisplayValue(view.resolvedBy)}`
        : "Resolved";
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
      content: formatApprovalCodeSection(
        `### ${systemAgent ? "Change" : "Command"}`,
        commandPreview,
      ),
    },
  ];
  if (commandSecondaryPreview) {
    components.push({
      type: ComponentType.TextDisplay,
      content: formatApprovalCodeSection("### Shell Preview", commandSecondaryPreview),
    });
  }
  if (view.metadata.length) {
    components.push({
      type: ComponentType.TextDisplay,
      content: view.metadata.map((item) => `- ${item.label}: ${item.value}`).join("\n"),
    });
  }
  if (pending) {
    components.push({
      type: ComponentType.ActionRow,
      components: view.actions.map((descriptor) => createApprovalActionButton(view, descriptor)),
    });
  }
  components.push(
    { type: ComponentType.Separator, divider: false, spacing: 1 },
    { type: ComponentType.TextDisplay, content: `-# ${footer}` },
  );
  return { type: ComponentType.Container, components, accent_color: colorToNumber(accentColor) };
}

function approvalTextLength(container: APIContainerComponent): number {
  return container.components.reduce(
    (length, component) =>
      length + (component.type === ComponentType.TextDisplay ? component.content.length : 0),
    0,
  );
}

function serializeApprovalContainer(container: APIContainerComponent) {
  if (approvalTextLength(container) > 4000) {
    throw new Error("Discord approval exceeds the provider text limit");
  }
  return stripUndefinedFields(serializePayload(buildExecApprovalPayload(container)));
}

function buildPendingExecDelivery(view: PendingApprovalView): DiscordPendingDelivery {
  if (view.approvalKind !== "exec") {
    return {
      body: stripUndefinedFields(
        serializePayload(buildExecApprovalPayload(createApprovalContainer(view))),
      ),
    };
  }
  const complete = createApprovalContainer(view, true);
  if (approvalTextLength(complete) <= 4000) {
    return { body: serializeApprovalContainer(complete) };
  }
  // Every read-only part precedes the one actionable message for this exact ID.
  // JSON can expand each UTF-16 code unit to six ASCII characters. Its smaller
  // raw chunk budget leaves room for quotes, fences, the exact ID, and part labels.
  const parts = [
    { label: "Command", text: view.commandText },
    ...(view.commandPreview && view.commandPreview !== view.commandText
      ? [{ label: "Shell Preview", text: view.commandPreview }]
      : []),
  ].flatMap(({ label, text }) => {
    const jsonString = text.includes("```");
    return chunkTextForOutbound(text, jsonString ? 500 : 1500, { preserveWhitespace: true }).map(
      (part) => ({ label, part, jsonString }),
    );
  });
  const detailBodies = parts.map(({ label, part, jsonString }, index) =>
    serializeApprovalContainer({
      type: ComponentType.Container,
      components: [
        {
          type: ComponentType.TextDisplay,
          content: `### Exec Approval Detail ${index + 1}/${parts.length}\nID: ${formatDiscordApprovalDisplayValue(view.approvalId)}\n${formatApprovalCodeSection(label, part, jsonString)}`,
        },
      ],
    }),
  );
  const actionable = createApprovalContainer(
    {
      ...view,
      commandText: `Review all ${parts.length} preceding detail messages for this approval before deciding. Full review: open approve/${encodeURIComponent(view.approvalId)} in the authenticated Control UI.`,
      commandPreview: null,
    },
    true,
  );
  return { body: serializeApprovalContainer(actionable), detailBodies };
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
  never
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
      return buildPendingExecDelivery(view);
    },
    buildResolvedResult: buildTerminalApprovalResult,
    buildExpiredResult: buildTerminalApprovalResult,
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
      onDeliveryUncertain,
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
      // Each destination is a distinct logical create. Reuse its nonce only across
      // retries so multi-target approvals cannot deduplicate into the wrong channel.
      const detailMessageIds: string[] = [];
      const reportUncertain = () =>
        onDeliveryUncertain?.(
          resolved.context.config.cleanupAfterResolve && detailMessageIds.length
            ? { discordChannelId: preparedTarget.discordChannelId, detailMessageIds }
            : undefined,
        );
      let message: Awaited<ReturnType<typeof createChannelMessage>> | undefined;
      let decisionAttempted = false;
      let decisionMayHaveDelivered = false;
      try {
        const bodies = [...(pendingPayload.detailBodies ?? []), pendingPayload.body];
        for (const [index, pendingBody] of bodies.entries()) {
          decisionAttempted = index === bodies.length - 1;
          const body = { ...pendingBody, nonce: createDiscordMessageNonce(), enforce_nonce: true };
          message = await discordRequest(
            async () => {
              try {
                return await createChannelMessage(rest, preparedTarget.discordChannelId, { body });
              } catch (error) {
                // A later rejection cannot disprove an earlier accepted create
                // whose response was lost. Keep its complete approval evidence.
                decisionMayHaveDelivered ||=
                  decisionAttempted && classifyDiscordDeliveryFailure(error) === "ambiguous";
                throw error;
              }
            },
            plannedTarget.surface === "origin" ? "send-approval-channel" : "send-approval",
            { safety: "nonce-protected-create" },
          );
          if (!message?.id) {
            if (decisionAttempted) {
              reportUncertain();
            } else if (resolved.context.config.cleanupAfterResolve) {
              await deleteApprovalDetailMessages(
                { rest, request: discordRequest },
                preparedTarget.discordChannelId,
                detailMessageIds,
              );
            }
            return null;
          }
          detailMessageIds.push(message.id);
        }
      } catch (error) {
        const finalFailure = classifyDiscordDeliveryFailure(error);
        if (
          decisionAttempted &&
          (decisionMayHaveDelivered || finalFailure === "ambiguous" || finalFailure === "unknown")
        ) {
          reportUncertain();
        } else if (resolved.context.config.cleanupAfterResolve) {
          await deleteApprovalDetailMessages(
            { rest, request: discordRequest },
            preparedTarget.discordChannelId,
            detailMessageIds,
          );
        }
        throw error;
      }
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
        ...(detailMessageIds.length > 1 ? { detailMessageIds: detailMessageIds.slice(0, -1) } : {}),
      };
    },
    updateEntry: async ({ cfg, accountId, context, entry, payload }) => {
      const resolved = resolveHandlerContext({ cfg, accountId, context });
      if (!resolved) {
        return;
      }
      const container = payload as APIContainerComponent;
      const { token } = resolved.context;
      const { discordChannelId, discordMessageId } = entry;
      if (discordMessageId === undefined) {
        if (resolved.context.config.cleanupAfterResolve) {
          await deleteApprovalDetailMessages(
            createDiscordClient({ cfg, token, accountId: resolved.accountId }),
            discordChannelId,
            entry.detailMessageIds,
          );
        }
        return;
      }
      const operations = resolved.context.config.cleanupAfterResolve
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
          try {
            await discordApprovalMessageUpdates.enqueue(discordMessageId, () =>
              discordRequest(request, `${operation}-approval`),
            );
          } finally {
            if (operation === "delete") {
              await deleteApprovalDetailMessages(
                { rest, request: discordRequest },
                discordChannelId,
                entry.detailMessageIds ?? [],
              );
            }
          }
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
