import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { resolveFastModeState } from "../agents/fast-mode.js";
import { resolveConfiguredModelRef } from "../agents/model-selection.js";
import { buildThinkingCatalog } from "../agents/model-thinking-default-core.js";
import { getChannelPlugin, getLoadedChannelPlugin } from "../channels/plugins/index.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.js";
import { isActiveRunSafePluginCommand } from "../plugins/plugin-command-runtime.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import {
  isRecoveredSkillCommand,
  recordRecoveredSkillCommand,
} from "../skills/discovery/skill-command-provenance.js";
import type { SkillCommandSpec } from "../skills/types.js";
import type { CommandTurnContext } from "./command-turn-context.js";
import { listChatCommands, listChatCommandsForConfig } from "./commands-registry-list.js";
import { resolveTextCommand } from "./commands-registry-normalize.js";
import { getChatCommands } from "./commands-registry.data.js";
import type {
  ChatCommandDefinition,
  CommandArgChoiceContext,
  CommandArgDefinition,
  CommandArgValues,
  CommandArgs,
  NativeCommandSpec,
} from "./commands-registry.types.js";

export { listChatCommands, listChatCommandsForConfig } from "./commands-registry-list.js";

export {
  maybeResolveTextAlias,
  normalizeCommandBody,
  resolveTextCommand,
} from "./commands-registry-normalize.js";

export { shouldHandleTextCommands } from "./commands-text-routing.js";

export type {
  ChatCommandDefinition,
  CommandArgDefinition,
  CommandArgValues,
  CommandArgs,
  CommandNormalizeOptions,
  NativeCommandSpec,
} from "./commands-registry.types.js";

type NativeCommandProviderLookupOptions = {
  includeBundledChannelFallback?: boolean;
};

function createNativeCommandNameMapper(
  provider?: string,
  options?: NativeCommandProviderLookupOptions,
): (command: ChatCommandDefinition) => string[] {
  const resolveNativeCommandName = !provider
    ? undefined
    : (options?.includeBundledChannelFallback === false
        ? getLoadedChannelPlugin(provider)
        : getChannelPlugin(provider)
      )?.commands?.resolveNativeCommandName;
  return (command) => {
    const primary = command.nativeName
      ? (resolveNativeCommandName?.({
          commandKey: command.key,
          defaultName: command.nativeName,
        }) ?? command.nativeName)
      : undefined;
    return [primary, ...(command.nativeAliases ?? [])].filter((name): name is string =>
      Boolean(name),
    );
  };
}

export function supportsNativeProvider(command: ChatCommandDefinition, provider?: string): boolean {
  if (!command.nativeProviders?.length) {
    return true;
  }
  const normalizedProvider = normalizeOptionalLowercaseString(provider);
  if (!normalizedProvider) {
    return false;
  }
  return command.nativeProviders.some(
    (candidate) => normalizeOptionalLowercaseString(candidate) === normalizedProvider,
  );
}

function listNativeSpecsFromCommands(
  commands: ChatCommandDefinition[],
  provider?: string,
  options?: NativeCommandProviderLookupOptions,
): NativeCommandSpec[] {
  const mapNativeCommandNames = createNativeCommandNameMapper(provider, options);
  return commands
    .filter(
      (command) =>
        command.scope !== "text" && command.nativeName && supportsNativeProvider(command, provider),
    )
    .flatMap((command) =>
      mapNativeCommandNames(command).map((name, index) => {
        const nativeSpec: NativeCommandSpec = {
          name,
          description: command.description,
          acceptsArgs: Boolean(command.acceptsArgs),
        };
        if (index > 0) {
          nativeSpec.isAlias = true;
        }
        if (command.args) {
          nativeSpec.args = command.args;
        }
        if (command.descriptionLocalizations) {
          nativeSpec.descriptionLocalizations = command.descriptionLocalizations;
        }
        if (isRecoveredSkillCommand(command)) {
          recordRecoveredSkillCommand(nativeSpec);
        }
        return nativeSpec;
      }),
    );
}

export function listNativeCommandSpecs(
  params?: {
    skillCommands?: SkillCommandSpec[];
    provider?: string;
  } & NativeCommandProviderLookupOptions,
): NativeCommandSpec[] {
  return listNativeSpecsFromCommands(
    listChatCommands({ skillCommands: params?.skillCommands }),
    params?.provider,
    params,
  );
}

export function listNativeCommandSpecsForConfig(
  cfg: OpenClawConfig,
  params?: {
    skillCommands?: SkillCommandSpec[];
    provider?: string;
  } & NativeCommandProviderLookupOptions,
): NativeCommandSpec[] {
  return listNativeSpecsFromCommands(
    listChatCommandsForConfig(cfg, params),
    params?.provider,
    params,
  );
}

export function mergeNativeCommandSpecs(params: {
  primary: readonly NativeCommandSpec[];
  secondary: readonly NativeCommandSpec[];
  reservedSecondaryNames?: ReadonlySet<string>;
  onCollision?: (normalizedName: string) => void;
}): NativeCommandSpec[] {
  const merged: NativeCommandSpec[] = [];
  const names = new Set<string>();
  const secondaryNames = params.primary.some(isRecoveredSkillCommand)
    ? new Set(params.secondary.map((spec) => normalizeOptionalLowercaseString(spec.name)))
    : undefined;
  for (const [specs, reportCollision] of [
    [params.primary, false],
    [params.secondary, true],
  ] as const) {
    for (const spec of specs) {
      const normalizedName = normalizeOptionalLowercaseString(spec.name);
      if (!normalizedName) {
        continue;
      }
      if (
        !reportCollision &&
        isRecoveredSkillCommand(spec) &&
        secondaryNames?.has(normalizedName) &&
        !params.reservedSecondaryNames?.has(normalizedName)
      ) {
        continue;
      }
      if (
        names.has(normalizedName) ||
        (reportCollision && params.reservedSecondaryNames?.has(normalizedName))
      ) {
        if (reportCollision) {
          params.onCollision?.(normalizedName);
        }
        continue;
      }
      names.add(normalizedName);
      merged.push(spec);
    }
  }
  return merged;
}

export function findCommandByNativeName(
  name: string,
  provider?: string,
  options?: NativeCommandProviderLookupOptions,
): ChatCommandDefinition | undefined {
  const normalized = normalizeOptionalLowercaseString(name);
  if (!normalized) {
    return undefined;
  }
  const mapNativeCommandNames = createNativeCommandNameMapper(provider, options);
  return getChatCommands().find(
    (command) =>
      command.scope !== "text" &&
      supportsNativeProvider(command, provider) &&
      mapNativeCommandNames(command).some(
        (nativeName) => normalizeOptionalLowercaseString(nativeName) === normalized,
      ),
  );
}

export function isActiveRunSafeCommandTurn(params: {
  commandTurn: CommandTurnContext;
  cfg: OpenClawConfig;
  provider?: string;
}): boolean {
  const { commandTurn } = params;
  if (
    (commandTurn.kind !== "native" && commandTurn.kind !== "text-slash") ||
    !commandTurn.authorized
  ) {
    return false;
  }
  const command =
    commandTurn.kind === "native"
      ? commandTurn.commandName
        ? findCommandByNativeName(commandTurn.commandName, params.provider, {
            includeBundledChannelFallback: false,
          })
        : undefined
      : (
          resolveTextCommand(commandTurn.body ?? "", params.cfg) ??
          (commandTurn.commandName
            ? resolveTextCommand(`/${commandTurn.commandName}`, params.cfg)
            : null)
        )?.command;
  if (!command) {
    return isActiveRunSafePluginCommand(commandTurn.body ?? `/${commandTurn.commandName ?? ""}`, {
      channel: params.provider ?? "",
    });
  }
  const policy = command.activeRunSafe;
  if (policy === undefined) {
    return false;
  }
  if (policy === true) {
    return true;
  }
  const typed = resolveTextCommand(commandTurn.body ?? "", params.cfg);
  return typed?.command.key === command.key && policy(typed.args ?? "");
}

export function parseCommandArgs(
  command: ChatCommandDefinition,
  raw?: string,
): CommandArgs | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!command.args || command.argsParsing === "none") {
    return { raw: trimmed };
  }
  const values: CommandArgValues = {};
  const tokens = trimmed.split(/\s+/);
  for (const [index, definition] of command.args.entries()) {
    if (index >= tokens.length) {
      break;
    }
    if (definition.captureRemaining) {
      values[definition.name] = tokens.slice(index).join(" ");
      break;
    }
    values[definition.name] = expectDefined(tokens[index], "command argument token");
  }
  return { raw: trimmed, values };
}

export function serializeCommandArgs(
  command: ChatCommandDefinition,
  args?: CommandArgs,
): string | undefined {
  if (!args) {
    return undefined;
  }
  const raw = args.raw?.trim();
  if (raw) {
    return raw;
  }
  if (!args.values || !command.args) {
    return undefined;
  }
  if (command.formatArgs) {
    return command.formatArgs(args.values);
  }
  const values = args.values;
  const parts: string[] = [];
  for (const definition of command.args) {
    const value = values[definition.name];
    if (value == null) {
      continue;
    }
    const rendered = typeof value === "string" ? value.trim() : String(value);
    if (!rendered) {
      continue;
    }
    parts.push(rendered);
    if (definition.captureRemaining) {
      break;
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export function buildCommandTextFromArgs(
  command: ChatCommandDefinition,
  args?: CommandArgs,
): string {
  const commandName = command.nativeName ?? command.key;
  const raw = serializeCommandArgs(command, args)?.trim();
  return raw ? `/${commandName} ${raw}` : `/${commandName}`;
}

type ResolvedCommandArgChoice = { value: string; label: string };

export function resolveCommandArgChoices(
  params: CommandArgChoiceContext & { agentId?: string },
): ResolvedCommandArgChoice[] {
  const { arg, cfg } = params;
  let choices = arg.choices;
  if (!choices) {
    return [];
  }
  if (typeof choices === "function") {
    const defaults =
      params.provider && params.model
        ? undefined
        : resolveConfiguredModelRef({
            cfg: cfg ?? {},
            agentId: params.agentId,
            defaultProvider: DEFAULT_PROVIDER,
          });
    const provider = params.provider ?? defaults?.provider;
    const model = params.model ?? defaults?.model;
    choices = choices({
      cfg,
      command: params.command,
      arg,
      provider,
      model,
      fastAutoOnSeconds:
        params.fastAutoOnSeconds ??
        (params.command.key === "fast" && params.agentId && provider && model
          ? resolveFastModeState({ cfg, provider, model, agentId: params.agentId })
              .fastAutoOnSeconds
          : undefined),
      agentRuntime: params.agentRuntime,
      catalog:
        params.catalog ??
        (cfg && provider && model ? buildThinkingCatalog({ cfg, provider, model }) : undefined),
    });
  }
  return choices.map((choice) =>
    typeof choice === "string" ? { value: choice, label: choice } : choice,
  );
}

export function canResolveCommandArgMenu<
  T extends { command: ChatCommandDefinition; args?: CommandArgs },
>(
  params: T,
): params is T & {
  command: ChatCommandDefinition & Required<Pick<ChatCommandDefinition, "args" | "argsMenu">>;
} {
  const { command, args } = params;
  if (!command.args || !command.argsMenu || command.argsParsing === "none") {
    return false;
  }
  if (args?.raw && !args.values) {
    return false;
  }
  return command.argsMenu === "auto"
    ? command.args.some((arg) => args?.values?.[arg.name] == null)
    : args?.values?.[command.argsMenu.arg] == null;
}

type CommandArgMenuParams = Omit<CommandArgChoiceContext, "arg"> & {
  args?: CommandArgs;
  session?: { agentId: string; sessionKey: string };
};

type ResolvedCommandArgMenu = {
  arg: CommandArgDefinition;
  choices: ResolvedCommandArgChoice[];
  title?: string;
};

/** @deprecated Use resolveCommandArgMenuAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
export function resolveCommandArgMenu(params: CommandArgMenuParams): ResolvedCommandArgMenu | null {
  warnPluginSdkDeprecation({
    family: "native-command-menu",
    method: "resolveCommandArgMenu",
    replacement: "resolveCommandArgMenuAsync",
  });
  const menu = resolveCommandArgMenuChoices(params);
  if (menu && params.command.key === "verbose" && params.cfg && params.session) {
    const { agentId, sessionKey } = params.session;
    const entry = loadSessionEntryReadOnly({
      agentId,
      storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
      sessionKey,
    });
    setVerboseMenuTitle(menu, params.command, params.cfg, agentId, entry?.verboseLevel);
  }
  return menu;
}

export async function resolveCommandArgMenuAsync(
  params: CommandArgMenuParams,
): Promise<ResolvedCommandArgMenu | null> {
  const menu = resolveCommandArgMenuChoices(params);
  if (menu && params.command.key === "verbose" && params.cfg && params.session) {
    const { agentId, sessionKey } = params.session;
    const entry = await readSessionEntryReadOnlyInWorker({
      agentId,
      storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
      sessionKey,
    });
    setVerboseMenuTitle(menu, params.command, params.cfg, agentId, entry?.verboseLevel);
  }
  return menu;
}

function setVerboseMenuTitle(
  menu: ResolvedCommandArgMenu,
  command: ChatCommandDefinition,
  cfg: OpenClawConfig,
  agentId: string,
  level: string | undefined,
): void {
  const effectiveLevel = level ?? resolveAgentConfig(cfg, agentId)?.verboseDefault ?? "off";
  menu.title = `Current verbose level: ${effectiveLevel}.\n${formatCommandArgMenuTitle({ command, menu })}`;
}

function resolveCommandArgMenuChoices(params: CommandArgMenuParams): ResolvedCommandArgMenu | null {
  if (!canResolveCommandArgMenu(params)) {
    return null;
  }
  const { command, args, cfg, provider, model, agentRuntime, catalog } = params;
  const resolvedCatalog =
    catalog ??
    (cfg && provider && model ? buildThinkingCatalog({ cfg, provider, model }) : undefined);
  const argSpec = command.argsMenu;
  for (const arg of command.args) {
    if (argSpec !== "auto" && arg.name !== argSpec.arg) {
      continue;
    }
    const choices = resolveCommandArgChoices({
      command,
      arg,
      cfg,
      provider,
      model,
      agentId: params.session?.agentId,
      fastAutoOnSeconds: params.fastAutoOnSeconds,
      agentRuntime,
      catalog: resolvedCatalog,
    });
    if (choices.length > 0) {
      return args?.values?.[arg.name] == null
        ? { arg, choices, title: argSpec !== "auto" ? argSpec.title : undefined }
        : null;
    }
  }
  return null;
}

export function formatCommandArgMenuTitle(params: {
  command: ChatCommandDefinition;
  menu: ResolvedCommandArgMenu;
}): string {
  const { command, menu } = params;
  if (menu.title) {
    return menu.title;
  }
  const commandLabel = command.nativeName ?? command.key;
  if (typeof menu.arg.choices === "function") {
    const options = menu.choices
      .map((choice) => choice.label.trim())
      .filter(Boolean)
      .join(", ");
    const suffix = options.length > 0 && options.length <= 160 ? `\nOptions: ${options}.` : "";
    return `Choose ${menu.arg.name} for /${commandLabel}.${suffix}`;
  }
  return `Choose ${menu.arg.description || menu.arg.name} for /${commandLabel}.`;
}
