import { readAcpSessionMetaForEntryAsync } from "../../acp/runtime/session-meta-readonly.js";
import { agentHarnessExposesOpenClawTools } from "../../agents/harness/tool-surface.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import {
  resolveEffectiveToolInventory,
  acquireEffectiveToolInventoryRuntimeModelContext,
} from "../../agents/tools-effective-inventory.js";
import { resolveSessionToolPreviewSandboxPolicy } from "../../agents/tools-effective-sandbox-policy.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import {
  prepareSkillCommandsForAgents,
  resolveSkillCommandInvocation,
} from "../../skills/discovery/chat-commands.js";
import { buildSkillsMessagePaginated } from "../command-status-builders.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import {
  buildCommandsMessage,
  buildCommandsMessagePaginated,
  buildHelpMessage,
  buildToolsMessage,
} from "../status.js";
import { buildThreadingToolContext } from "./agent-runner-utils.js";
import { resolveChannelAccountId } from "./channel-context.js";
import {
  commandReply,
  defineAuthorizedTextCommand,
  matchCommandPrefix,
  rejectUnauthorizedCommand,
} from "./command-gates.js";
import { buildExportSessionReply } from "./commands-export-session.js";
import { buildExportTrajectoryCommandReply } from "./commands-export-trajectory.js";
import { buildStatusPluginsReply, buildStatusReply } from "./commands-status.js";
import type { CommandHandler, HandleCommandsParams } from "./commands-types.js";
import { extractExplicitGroupId } from "./group-id.js";
import { resolveReplyToMode } from "./reply-threading.js";

async function resolveSkillCommands(params: HandleCommandsParams, requireFullList = false) {
  if (
    params.skillCommands !== undefined &&
    (!requireFullList || params.skillCommands.length > 0 || !params.loadSkillCommands)
  ) {
    return params.skillCommands;
  }
  if (params.loadSkillCommands) {
    return params.loadSkillCommands();
  }
  return prepareSkillCommandsForAgents({
    cfg: params.cfg,
    agentIds: [params.agentId],
    sessionEntry: params.sessionEntry,
    sessionKey: params.sessionKey,
  });
}

export const handleHelpCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/help", match: (body) => (body === "/help" ? true : null) },
  (params) => commandReply(buildHelpMessage(params.cfg)),
);

export const handleCommandsListCommand: CommandHandler = defineAuthorizedTextCommand(
  {
    label: "/commands",
    match: (body) => matchCommandPrefix(body, "/commands"),
  },
  async (params, query) => {
    const skillCommands = await resolveSkillCommands(params, true);
    const surface = params.ctx.Surface;
    const commandPlugin = surface ? getChannelPlugin(surface) : null;
    const paginated = buildCommandsMessagePaginated(params.cfg, skillCommands, {
      page: 1,
      query,
      surface,
    });
    const channelData = commandPlugin?.commands?.buildCommandsListChannelData?.({
      currentPage: paginated.currentPage,
      totalPages: paginated.totalPages,
      agentId: params.agentId,
      cfg: params.cfg,
      accountId: resolveChannelAccountId(params),
      isGroup: params.isGroup,
    });
    if (channelData) {
      return commandReply({ text: paginated.text, channelData });
    }

    return commandReply(
      buildCommandsMessage(params.cfg, skillCommands, {
        query,
        surface,
        ...(paginated.totalPages > 1 ? { forcePaginatedList: false } : {}),
      }),
    );
  },
);

export const handleSkillCommandUsage: CommandHandler = defineAuthorizedTextCommand(
  {
    label: "/skill",
    match: (body) => matchCommandPrefix(body, "/skill"),
  },
  async (params, query) => {
    const normalized = params.command.commandBodyNormalized;
    const [, rawName] = normalized.match(/^\/skill(?:\s+([^\s]+))?/u) ?? [];
    const skillCommands = await resolveSkillCommands(params, true);
    if (
      rawName &&
      resolveSkillCommandInvocation({ commandBodyNormalized: normalized, skillCommands })
    ) {
      return null;
    }
    const commandPlugin = params.ctx.Surface ? getChannelPlugin(params.ctx.Surface) : null;
    const buildChannelData = commandPlugin?.commands?.buildSkillsListChannelData;
    if (buildChannelData && skillCommands.length > 0) {
      const searchQuery = query.startsWith("/") ? query.slice(1) : query;
      const list = buildSkillsMessagePaginated(skillCommands, { query: searchQuery });
      const channelData = buildChannelData({
        skills: list.skills,
        currentPage: list.currentPage,
        totalPages: list.totalPages,
        cfg: params.cfg,
        accountId: resolveChannelAccountId(params),
        isGroup: params.isGroup,
      });
      return commandReply(
        channelData
          ? { text: list.text, channelData }
          : buildSkillsMessagePaginated(skillCommands, { query: searchQuery, buttons: false }).text,
      );
    }
    const prefix = rawName ? `Unknown skill: ${rawName}\n\n` : "";
    const lines = ["Usage: /skill <name> [input]"];
    if (skillCommands.length > 0) {
      const names = skillCommands.slice(0, 8).map((command) => command.skillName || command.name);
      lines.push("", `Available: ${names.join(", ")}`);
      lines.push(
        `More: /commands${skillCommands.length > names.length ? ` (${skillCommands.length - names.length} more)` : ""}`,
      );
    } else {
      lines.push("", "Use /commands to list available skill commands.");
    }
    return commandReply(`${prefix}${lines.join("\n")}`);
  },
);

export const handleToolsCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const normalized = params.command.commandBodyNormalized;
  let verbose;
  if (normalized === "/tools" || normalized === "/tools compact") {
    verbose = false;
  } else if (normalized === "/tools verbose") {
    verbose = true;
  } else if (normalized.startsWith("/tools ")) {
    return commandReply("Usage: /tools [compact|verbose]");
  } else {
    return null;
  }
  if (rejectUnauthorizedCommand(params, "/tools")) {
    return { shouldContinue: false };
  }
  const model = params.model;
  if (!model) {
    return commandReply(NO_MODEL_CONFIGURED_MESSAGE);
  }

  try {
    const effectiveAccountId = resolveChannelAccountId(params);
    const targetSessionEntry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;
    const sessionBound = Boolean(params.sessionKey);
    const threadingContext = buildThreadingToolContext({
      sessionCtx: params.ctx,
      config: params.cfg,
      hasRepliedRef: undefined,
    });
    const inventoryModelContext = () => ({
      cfg: params.cfg,
      agentId: params.agentId,
      agentDir: sessionBound ? undefined : params.agentDir,
      workspaceDir: params.workspaceDir,
      modelProvider: params.provider,
      modelId: model,
    });
    await using acquired =
      await acquireEffectiveToolInventoryRuntimeModelContext(inventoryModelContext());
    return await acquired.run(async (runtimeModelContext) => {
      const gateway = getInProcessGatewayRequestContext(
        readChannelContextGatewayContextResolver(params.rootCtx ?? params.ctx),
      );
      const agentRuntime = resolveEffectiveAgentRuntime({
        cfg: params.cfg,
        provider: params.provider,
        modelId: model,
        modelApi: runtimeModelContext.modelApi,
        modelBaseUrl: runtimeModelContext.runtimeModel?.baseUrl,
        agentScope: { kind: "prepared", agentId: params.agentId },
        sessionKey: params.sessionKey,
        sessionEntry: targetSessionEntry,
      });
      const githubPublicationAvailable =
        sessionBound &&
        gateway &&
        !gateway.localEmbedded &&
        agentHarnessExposesOpenClawTools(agentRuntime) &&
        !(await readAcpSessionMetaForEntryAsync({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          entry: targetSessionEntry,
        }))
          ? true
          : undefined;
      const result = await resolveEffectiveToolInventory({
        ...inventoryModelContext(),
        sessionKey: params.sessionKey,
        githubPublicationAvailable,
        agentRuntime,
        sandboxToolPolicy: await resolveSessionToolPreviewSandboxPolicy({
          cfg: params.cfg,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionEntry: targetSessionEntry,
          context: gateway,
          agentRuntime,
        }),
        modelApi: runtimeModelContext.modelApi,
        runtimeModel: runtimeModelContext.runtimeModel,
        messageProvider: params.command.channel,
        senderId: params.command.senderId,
        senderName: params.ctx.SenderName,
        senderUsername: params.ctx.SenderUsername,
        senderE164: params.ctx.SenderE164,
        accountId: effectiveAccountId,
        currentChannelId: threadingContext.currentChannelId,
        currentThreadTs:
          params.ctx.MessageThreadId !== undefined ? String(params.ctx.MessageThreadId) : undefined,
        currentMessageId: threadingContext.currentMessageId,
        groupId: targetSessionEntry?.groupId ?? extractExplicitGroupId(params.ctx.From),
        groupChannel:
          targetSessionEntry?.groupChannel ?? params.ctx.GroupChannel ?? params.ctx.GroupSubject,
        groupSpace: targetSessionEntry?.space ?? params.ctx.GroupSpace,
        replyToMode: resolveReplyToMode(
          params.cfg,
          params.ctx.OriginatingChannel ?? params.ctx.Provider,
          effectiveAccountId,
          params.ctx.ChatType,
        ),
      });
      return commandReply(buildToolsMessage(result, { verbose }));
    });
  } catch {
    return commandReply("Couldn't load available tools right now. Try again in a moment.");
  }
};

export const handleStatusCommand: CommandHandler = defineAuthorizedTextCommand(
  {
    label: "/status",
    match: (body, params) => {
      const normalized = body.trim();
      return params.directives.hasStatusDirective ||
        matchCommandPrefix(normalized, "/status") !== null
        ? normalized
        : null;
    },
  },
  async (params, normalizedStatusCommand) => {
    if (normalizedStatusCommand === "/status plugins") {
      const reply = await buildStatusPluginsReply(params);
      return commandReply(reply);
    }
    if (normalizedStatusCommand.startsWith("/status ")) {
      return commandReply(
        setReplyPayloadMetadata(
          { text: "⚠️ Unknown /status subcommand. Try /status or /status plugins." },
          { contextFreeCommand: true },
        ),
      );
    }
    const targetSessionEntry = params.sessionStore?.[params.sessionKey] ?? params.sessionEntry;
    const reply = await buildStatusReply({
      ...params,
      sessionEntry: targetSessionEntry,
      parentSessionKey: targetSessionEntry?.parentSessionKey ?? params.ctx.ParentSessionKey,
      mediaDecisions: params.ctx.MediaUnderstandingDecisions,
    });
    return commandReply(reply);
  },
);

export const handleExportSessionCommand: CommandHandler = defineAuthorizedTextCommand(
  {
    label: "/export-session",
    match: (body) =>
      matchCommandPrefix(body, "/export-session") ?? matchCommandPrefix(body, "/export"),
    ownerOnly: true,
  },
  async (params) => commandReply(await buildExportSessionReply(params)),
);

export const handleExportTrajectoryCommand: CommandHandler = defineAuthorizedTextCommand(
  {
    label: "/export-trajectory",
    match: (body) =>
      matchCommandPrefix(body, "/export-trajectory") ?? matchCommandPrefix(body, "/trajectory"),
    ownerOnly: true,
  },
  async (params) => commandReply(await buildExportTrajectoryCommandReply(params)),
);
