import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { loadPublishedGatewayReplyDispatchRuntime } from "../agents/prepared-model-runtime.js";
import { copyConversationBindingRouteFacts } from "../channels/conversation-binding-route-facts.js";
import { DEFAULT_RESET_TRIGGERS } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.js";
import { matchPluginCommand } from "../plugins/commands.js";
import type { prepareSkillCommandsForWorkspace } from "../skills/discovery/chat-commands.runtime.js";
import { listChatCommands, listChatCommandsForConfig } from "./commands-registry-list.js";
import { matchesNormalizedTextAlias, normalizeCommandBody } from "./commands-registry-normalize.js";
import { listReservedChatSlashCommandNames } from "./commands-registry.data.js";
import type { CommandNormalizeOptions } from "./commands-registry.types.js";
import { isAbortRequestText } from "./reply/abort-primitives.js";
import { isBangCommandInput } from "./reply/bash-command-input.js";
import { stripInboundMetadata } from "./reply/strip-inbound-meta.js";
import type { MsgContext } from "./templating.js";

function normalizeControlCommandBody(text?: string, options?: CommandNormalizeOptions): string {
  return normalizeCommandBody(stripInboundMetadata(text?.trim() ?? ""), options);
}

function hasNormalizedControlCommand(normalizedBody: string, cfg?: OpenClawConfig): boolean {
  if (!normalizedBody) {
    return false;
  }
  return matchesNormalizedTextAlias(
    normalizedBody,
    cfg ? listChatCommandsForConfig(cfg) : listChatCommands(),
  );
}

export function hasControlCommand(
  text?: string,
  cfg?: OpenClawConfig,
  options?: CommandNormalizeOptions,
): boolean {
  return hasNormalizedControlCommand(normalizeControlCommandBody(text, options), cfg);
}

export { hasControlCommand as isControlCommandMessage };

export async function hasExecutableCommand(
  text: string | readonly string[],
  cfg: OpenClawConfig,
  options: CommandNormalizeOptions & {
    channel: string;
    agentId?: string;
    groupContext?: MsgContext;
    skillContext?: {
      sessionKey: string;
      storePath: string;
      route?: Parameters<typeof copyConversationBindingRouteFacts>[0];
    };
  },
): Promise<boolean> {
  let workspaceSkills: ReturnType<typeof prepareSkillCommandsForWorkspace> | undefined;
  let publishedRuntime: ReturnType<typeof loadPublishedGatewayReplyDispatchRuntime> | undefined;
  const skillContext = options.skillContext;
  const getReplyRuntime = (agentId: string) => {
    publishedRuntime ??= skillContext
      ? import("../agents/prepared-model-runtime.js").then(async (runtime) => {
          let runtimeAgentId = agentId;
          if (skillContext.route) {
            const { resolveBoundAcpDispatchRuntimeOwner } =
              await import("./reply/dispatch-from-config.context.js");
            const ctx = { AgentId: agentId, SessionKey: skillContext.sessionKey };
            copyConversationBindingRouteFacts(skillContext.route, ctx);
            runtimeAgentId = resolveBoundAcpDispatchRuntimeOwner({
              ctx,
              cfg,
              sessionKey: skillContext.sessionKey,
            });
          }
          return runtime.loadPublishedGatewayReplyDispatchRuntime({
            agentId: runtimeAgentId,
          });
        })
      : Promise.resolve(undefined);
    return publishedRuntime;
  };
  const getWorkspaceSkills = () => {
    workspaceSkills ??= (async () => {
      const [scope, skills, sessions, rollover] = await Promise.all([
        import("../agents/agent-scope-config.js"),
        import("../skills/discovery/chat-commands.runtime.js"),
        import("../config/sessions/session-entry-read-runtime.js"),
        import("./reply/session-rollover-state.js"),
      ]);
      const agentId = options.agentId ?? scope.resolveDefaultAgentId(cfg);
      const sessionKey = options.skillContext?.sessionKey;
      const sessionEntry = options.skillContext
        ? await sessions.readSessionEntryReadOnlyInWorker({
            agentId,
            storePath: options.skillContext.storePath,
            sessionKey: options.skillContext.sessionKey,
          })
        : undefined;
      const replyRuntime = await getReplyRuntime(agentId);
      const contexts =
        sessionEntry && sessionKey
          ? [sessionEntry, rollover.resolveReplySessionRolloverState(sessionEntry, sessionKey)]
          : [undefined];
      const catalogs = await Promise.all(
        contexts.map((entry) =>
          skills.prepareSkillCommandsForWorkspace({
            cfg,
            agentId,
            workspaceDir:
              replyRuntime?.workspaceDir ?? scope.resolveAgentWorkspaceDir(cfg, agentId),
            sessionKey,
            sessionEntry: entry
              ? { ...entry, toolOverrides: { ...entry.toolOverrides, skills: undefined } }
              : undefined,
            includeAllowlistHidden: true,
          }),
        ),
      );
      return catalogs.flat();
    })();
    return workspaceSkills;
  };
  const { resolveSessionResetCommand, resolveCommandDetectionBody } =
    await import("./reply/session-reset-command.js");
  const { stripCommandDetectionMentions } = await import("./reply/mention-command-detection.js");
  for (const candidate of typeof text === "string" ? [text] : text) {
    const raw = stripInboundMetadata(candidate.trim());
    if (options.groupContext && hasControlCommand(raw, undefined, options)) {
      return true;
    }
    const prepared = options.groupContext
      ? stripCommandDetectionMentions(raw, cfg, options.agentId)
      : raw;
    const commandText = normalizeCommandBody(prepared, { ...options, preserveArguments: true });
    const agentId =
      options.agentId ??
      (await import("../agents/agent-scope-config.js")).resolveDefaultAgentId(cfg);
    const reset = resolveSessionResetCommand({
      ctx: { ...options.groupContext, BotUsername: options.botUsername },
      cfg,
      agentId,
      isGroup: Boolean(options.groupContext),
      commandText,
      rawText: raw,
      resetTriggers: cfg.session?.resetTriggers?.length
        ? cfg.session.resetTriggers
        : DEFAULT_RESET_TRIGGERS,
      resetAuthorized: true,
    });
    if (reset.matchedResetTriggerLower || reset.softResetMatched) {
      return true;
    }
    const body = normalizeCommandBody(
      resolveCommandDetectionBody({
        ctx: options.groupContext ?? {},
        cfg,
        agentId,
        isGroup: Boolean(options.groupContext),
        triggerBodyNormalized: reset.triggerBodyNormalized,
      }),
      { ...options, preserveArguments: true },
    );
    if (isAbortRequestText(body, options) || (body.startsWith("!") && isBangCommandInput(body))) {
      return true;
    }
    if (!body.startsWith("/")) {
      continue;
    }
    if (hasControlCommand(body, undefined, options)) {
      return true;
    }
    const [directives, inline, aliases] = await Promise.all([
      import("./reply/directive-handling.parse.js"),
      import("./reply/reply-inline.js"),
      import("./reply/get-reply-model-aliases.js"),
    ]);
    const directiveText = options.groupContext
      ? normalizeCommandBody(raw, { ...options, preserveArguments: true })
      : commandText;
    const modelAliases = aliases.listCommandModelAliases(cfg, options.agentId, directiveText);
    const reservedCommands = modelAliases.length
      ? listReservedChatSlashCommandNames()
      : new Set<string>();
    const parsed = directives.parseInlineSessionDirectives(directiveText, {
      modelAliases: modelAliases.filter(
        (alias) => !reservedCommands.has(normalizeLowercaseStringOrEmpty(alias)),
      ),
    });
    if (
      directives.hasSessionDirectives(parsed) ||
      parsed.hasStatusDirective ||
      inline.extractInlineSimpleCommand(parsed.cleaned) !== null
    ) {
      return true;
    }
    const [plugins, skills, scope] = await Promise.all([
      import("../plugins/plugin-command-runtime.js"),
      import("../skills/discovery/chat-command-invocation.js"),
      import("../plugins/runtime/gateway-request-scope.js"),
    ]);
    const replyRuntime = await getReplyRuntime(agentId);
    const recognizePluginOrSkill = async () =>
      Boolean(
        plugins.matchPluginCommandInvocation(plugins.createPluginCommandRuntime(), body, {
          channel: options.channel,
        }),
      ) ||
      skills.resolveSkillCommandInvocation({
        commandBodyNormalized: body,
        skillCommands: await getWorkspaceSkills(),
      }) !== null;
    if (
      await (replyRuntime
        ? scope.withPluginRuntimeRegistryScope(
            replyRuntime.inboundPluginRegistry,
            recognizePluginOrSkill,
          )
        : recognizePluginOrSkill())
    ) {
      return true;
    }
  }
  return false;
}

export function isSessionBoundaryCommandText(
  text?: string,
  options?: CommandNormalizeOptions,
): boolean {
  const normalized = normalizeControlCommandBody(text, options);
  return (
    /^\/(?:new|reset)(?:\s|$)/i.test(normalized) && !/^\/reset\s+soft(?:\s|$)/i.test(normalized)
  );
}

export function hasInlineCommandTokens(text?: string): boolean {
  return /(?:^|\s)[/!][a-z]/i.test(text ?? "");
}

function hasCommandSyntax(
  text?: string,
  cfg?: OpenClawConfig,
  options?: CommandNormalizeOptions,
): boolean {
  if (
    isBangCommandInput(text) ||
    hasControlCommand(text, cfg, options) ||
    hasInlineCommandTokens(text)
  ) {
    return true;
  }
  const commandBody = text?.match(/(?:^|\s)(\/\s+[a-z][\s\S]*)/i)?.[1];
  return commandBody ? matchPluginCommand(commandBody) !== null : false;
}

export function shouldComputeCommandAuthorized(
  text?: string,
  cfg?: OpenClawConfig,
  options?: CommandNormalizeOptions,
): boolean {
  const bangCandidate = text?.match(/(?:^|\s)(![\s\S]*)/)?.[1];
  return hasCommandSyntax(text, cfg, options) || isBangCommandInput(bangCandidate);
}
