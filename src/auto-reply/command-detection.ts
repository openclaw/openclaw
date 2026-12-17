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
    sessionContext?: MsgContext;
    skillContext?: Pick<
      Parameters<typeof prepareSkillCommandsForWorkspace>[0],
      "sessionEntry" | "sessionKey" | "skillFilter"
    >;
  },
): Promise<boolean> {
  let commandAgentId = options.agentId;
  let workspaceSkills: ReturnType<typeof prepareSkillCommandsForWorkspace> | undefined;
  let allWorkspaceSkills: Awaited<ReturnType<typeof prepareSkillCommandsForWorkspace>> | undefined;
  let inlineModelMatcher: Promise<(raw: string) => boolean> | undefined;
  const getWorkspaceSkills = () => {
    workspaceSkills ??= (async () => {
      const [scope, skills, filters, agentFilters] = await Promise.all([
        import("../agents/agent-scope-config.js"),
        import("../skills/discovery/chat-commands.runtime.js"),
        import("./reply/skill-filter.js"),
        import("../skills/discovery/agent-filter.js"),
      ]);
      const session = options.sessionContext
        ? await (
            await import("./reply/session-initialization-admission.js")
          ).resolveReplySessionSkillContext({ cfg, ctx: options.sessionContext })
        : undefined;
      const agentId = session?.agentId ?? options.agentId ?? scope.resolveDefaultAgentId(cfg);
      commandAgentId = agentId;
      let sessionEntry = session ? session.sessionEntry : options.skillContext?.sessionEntry;
      const sessionKey = session?.sessionKey ?? options.skillContext?.sessionKey;
      if (!session && !sessionEntry && sessionKey) {
        const [sessions, paths] = await Promise.all([
          import("../config/sessions/session-entry-read-runtime.js"),
          import("../config/sessions/paths.js"),
        ]);
        sessionEntry = await sessions.readSessionEntryReadOnlyInWorker({
          agentId,
          storePath: paths.resolveSessionStorePathCore(cfg.session?.store, { agentId }),
          sessionKey,
        });
      }
      const skillParams = {
        cfg,
        agentId,
        workspaceDir: scope.resolveAgentWorkspaceDir(cfg, agentId),
        sessionEntry,
        sessionKey,
        skillFilter: filters.mergeSkillFilters(
          options.skillContext?.skillFilter,
          agentFilters.resolveEffectiveAgentSkillFilter(cfg, agentId),
        ),
      };
      const prepared = skills.prepareSkillCommandsForWorkspace(skillParams);
      if (skillParams.skillFilter !== undefined) {
        const [commands, allCommands] = await Promise.all([
          prepared,
          skills.prepareSkillCommandsForWorkspace({ ...skillParams, includeAllowlistHidden: true }),
        ]);
        allWorkspaceSkills = allCommands;
        return commands;
      }
      return prepared;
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
    const skillCommands = await getWorkspaceSkills();
    const directiveText = options.groupContext
      ? normalizeCommandBody(raw, { ...options, preserveArguments: true })
      : body;
    const modelAliases = aliases.filterCommandModelAliases(
      aliases.listCommandModelAliases(cfg, commandAgentId, directiveText),
      skillCommands,
    );
    let parsed = directives.parseInlineSessionDirectives(directiveText, { modelAliases });
    if (parsed.hasModelDirective && parsed.modelDirectiveSource === "model") {
      const model = await import("./reply/model-selection-directive.js");
      if (
        model.needsInlineModelDirectiveMatcher({
          directives: parsed,
          ctx: options.groupContext ?? {},
          cfg,
          agentId: commandAgentId,
          isGroup: Boolean(options.groupContext),
        })
      ) {
        inlineModelMatcher ??= (async () => {
          const [scope, defaults] = await Promise.all([
            import("../agents/agent-scope-config.js"),
            import("./reply/directive-handling.defaults.js"),
          ]);
          const agentId = commandAgentId ?? scope.resolveDefaultAgentId(cfg);
          return (
            await model.prepareInlineModelDirectiveMatcher({
              cfg,
              agentId,
              ...defaults.resolveDefaultModel({ cfg, agentId }),
            })
          ).isKnownInlineModel;
        })();
        parsed = directives.parseInlineSessionDirectives(directiveText, {
          modelAliases,
          isKnownInlineModel: await inlineModelMatcher,
        });
      }
    }
    if (
      directives.hasSessionDirectives(parsed) ||
      parsed.hasStatusDirective ||
      inline.extractInlineSimpleCommand(parsed.cleaned) !== null ||
      skills.resolveSkillCommandInvocation({
        commandBodyNormalized: body,
        skillCommands: allWorkspaceSkills ?? skillCommands,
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
