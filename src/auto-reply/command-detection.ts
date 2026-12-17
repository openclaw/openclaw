import { DEFAULT_RESET_TRIGGERS } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.js";
import { matchPluginCommand } from "../plugins/commands.js";
import type { prepareSkillCommandsForWorkspace } from "../skills/discovery/chat-commands.runtime.js";
import { listChatCommands, listChatCommandsForConfig } from "./commands-registry-list.js";
import { matchesNormalizedTextAlias, normalizeCommandBody } from "./commands-registry-normalize.js";
import type { CommandNormalizeOptions } from "./commands-registry.types.js";
import { shouldHandleTextCommands } from "./commands-text-routing.js";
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
    skillContext?: { sessionKey: string; storePath: string };
  },
): Promise<boolean> {
  let workspaceSkills: ReturnType<typeof prepareSkillCommandsForWorkspace> | undefined;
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
      const replyRuntime = sessionKey
        ? await (
            await import("../agents/prepared-model-runtime.js")
          ).loadPublishedGatewayReplyDispatchRuntime({ agentId })
        : undefined;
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
  const { resolveSessionResetCommand } = await import("./reply/session-reset-command.js");
  for (const candidate of typeof text === "string" ? [text] : text) {
    const raw = stripInboundMetadata(candidate.trim());
    if (options.groupContext && hasControlCommand(raw, cfg, options)) {
      return true;
    }
    const prepared = options.groupContext
      ? (await import("./reply/mentions.js")).stripMentions(
          raw,
          options.groupContext,
          cfg,
          options.agentId,
        )
      : raw;
    const body = normalizeCommandBody(prepared, { ...options, preserveArguments: true });
    const reset = resolveSessionResetCommand({
      ctx: { ...options.groupContext, BotUsername: options.botUsername },
      cfg,
      agentId:
        options.agentId ??
        (await import("../agents/agent-scope-config.js")).resolveDefaultAgentId(cfg),
      isGroup: Boolean(options.groupContext),
      commandText: body,
      rawText: raw,
      resetTriggers: cfg.session?.resetTriggers?.length
        ? cfg.session.resetTriggers
        : DEFAULT_RESET_TRIGGERS,
      resetAuthorized: true,
    });
    if (reset.matchedResetTriggerLower || reset.softResetMatched) {
      return true;
    }
    if (isAbortRequestText(body, options) || isBangCommandInput(body)) {
      return true;
    }
    if (!body.startsWith("/") || !shouldHandleTextCommands({ cfg, surface: options.channel })) {
      continue;
    }
    if (hasControlCommand(prepared, cfg, options)) {
      return true;
    }
    const [plugins, directives, inline, aliases, skills] = await Promise.all([
      import("../plugins/plugin-command-runtime.js"),
      import("./reply/directive-handling.parse.js"),
      import("./reply/reply-inline.js"),
      import("./reply/get-reply-model-aliases.js"),
      import("../skills/discovery/chat-command-invocation.js"),
    ]);
    if (
      plugins.matchPluginCommandInvocation(plugins.createPluginCommandRuntime(), body, {
        channel: options.channel,
      })
    ) {
      return true;
    }
    const directiveText = options.groupContext
      ? normalizeCommandBody(raw, { ...options, preserveArguments: true })
      : body;
    const parsed = directives.parseInlineSessionDirectives(directiveText, {
      modelAliases: aliases.listCommandModelAliases(cfg, options.agentId, directiveText),
    });
    if (
      directives.hasSessionDirectives(parsed) ||
      parsed.hasStatusDirective ||
      inline.extractInlineSimpleCommand(parsed.cleaned) !== null ||
      skills.resolveSkillCommandInvocation({
        commandBodyNormalized: body,
        skillCommands: await getWorkspaceSkills(),
      }) !== null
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
