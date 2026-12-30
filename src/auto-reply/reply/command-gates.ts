import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { adoptBeforeDispatch } from "../../channels/message/ingress-drain-lifecycle.js";
import { formatCommandOwnerHint } from "../../commands/doctor-command-owner.js";
import {
  isCommandFlagEnabled,
  isRestartEnabled,
  type CommandFlagKey,
} from "../../config/commands.flags.js";
import { logVerbose } from "../../globals.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isNativeCommandTurn, resolveCommandTurnContext } from "../command-turn-context.js";
import type { ReplyPayload } from "../types.js";
import type {
  CommandHandler,
  CommandHandlerResult,
  HandleCommandsParams,
} from "./commands-types.js";

export function commandReply(reply: string | ReplyPayload | undefined): CommandHandlerResult {
  return { shouldContinue: false, reply: typeof reply === "string" ? { text: reply } : reply };
}

export function renderCommandJsonBlock(label: string, value: unknown): string {
  return `${label}\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

export function matchCommandPrefix(
  body: string,
  command: string,
  options: { allowColon?: boolean } = {},
): string | null {
  return body === command
    ? ""
    : body.startsWith(`${command} `) || (options.allowColon && body.startsWith(`${command}:`))
      ? body.slice(command.length + 1).trim()
      : null;
}

export function defineAuthorizedTextCommand<T>(
  options: {
    label: string;
    match: (body: string, params: HandleCommandsParams) => T | null;
    ownerOnly?: boolean | ((params: HandleCommandsParams, match: T) => boolean);
  },
  run: (
    params: HandleCommandsParams,
    match: T,
  ) => Promise<CommandHandlerResult | null> | CommandHandlerResult | null,
): CommandHandler {
  return async (params, allowTextCommands) => {
    if (!allowTextCommands) {
      return null;
    }
    const match = options.match(params.command.commandBodyNormalized, params);
    if (match === null) {
      return null;
    }
    const unauthorized = rejectUnauthorizedCommand(params, options.label);
    if (unauthorized) {
      return unauthorized;
    }
    const ownerOnly =
      typeof options.ownerOnly === "function"
        ? options.ownerOnly(params, match)
        : options.ownerOnly;
    return ownerOnly
      ? (rejectNonOwnerCommand(params, options.label) ?? run(params, match))
      : run(params, match);
  };
}

export function defineGatewayControlCommand(
  label: "/restart" | "/update",
  run: (params: HandleCommandsParams) => ReturnType<CommandHandler>,
): CommandHandler {
  return defineAuthorizedTextCommand(
    {
      label,
      match: (body) => (body === label ? true : null),
      ownerOnly: true,
    },
    async (params) => {
      if (!isRestartEnabled(params.cfg)) {
        return commandReply(`⚠️ ${label} is disabled (commands.restart=false).`);
      }
      await adoptBeforeDispatch(params.opts?.turnAdoptionLifecycle);
      return rejectNonOwnerCommand(params, label) ?? run(params);
    },
  );
}

export function rejectUnauthorizedCommand(
  params: HandleCommandsParams,
  commandLabel: string,
): CommandHandlerResult | null {
  if (params.command.isAuthorizedSender) {
    try {
      params.command.assertAuthorizedCurrent?.();
      return null;
    } catch {}
  }
  logVerbose(
    `Ignoring ${commandLabel} from unauthorized sender: ${redactIdentifier(params.command.senderId)}`,
  );
  if (isNativeCommandTurn(resolveCommandTurnContext(params.ctx))) {
    return commandReply("You are not authorized to use this command.");
  }
  if (isInternalMessageChannel(params.command.channel)) {
    return commandReply(
      'You are not authorized to use this command: `commands.allowFrom` does not include this Gateway client. Add your Gateway user profile ID to `commands.allowFrom`, or move its `"*"` entries to per-channel keys so Control UI commands follow operator access.',
    );
  }
  return { shouldContinue: false };
}

export function rejectNonOwnerCommand(
  params: HandleCommandsParams,
  commandLabel: string,
): CommandHandlerResult | null {
  if (params.command.senderIsOwner) {
    return null;
  }
  logVerbose(
    `Ignoring ${commandLabel} from non-owner sender: ${redactIdentifier(params.command.senderId)}`,
  );
  if (!params.command.isAuthorizedSender) {
    return rejectUnauthorizedCommand(params, commandLabel);
  }
  const hint = formatCommandOwnerHint({
    cfg: params.cfg,
    channel: params.command.channel,
    accountId: params.ctx.AccountId,
    id: params.command.senderId,
  });
  return commandReply(`You are not authorized to use this owner-only command. ${hint}`);
}

export function requireGatewayClientScope(
  params: Pick<HandleCommandsParams, "ctx">,
  config: {
    label: string;
    allowedScopes: string[];
    missingText: string;
  },
): CommandHandlerResult | null {
  const scopes = params.ctx.GatewayClientScopes;
  if (!Array.isArray(scopes)) {
    return null;
  }
  if (config.allowedScopes.some((scope) => scopes.includes(scope))) {
    return null;
  }
  logVerbose(
    `Ignoring ${config.label} from gateway client missing scope: ${config.allowedScopes.join(" or ")}`,
  );
  return commandReply(config.missingText);
}

export function buildDisabledCommandReply(params: {
  label: string;
  configKey: CommandFlagKey;
  disabledVerb?: "is" | "are";
  docsUrl?: string;
}): ReplyPayload {
  const disabledVerb = params.disabledVerb ?? "is";
  const docsSuffix = params.docsUrl ? ` Docs: ${params.docsUrl}` : "";
  return {
    text: `⚠️ ${params.label} ${disabledVerb} disabled. Set commands.${params.configKey}=true to enable.${docsSuffix}`,
  };
}

export function requireCommandFlagEnabled(
  cfg: { commands?: unknown } | undefined,
  params: Parameters<typeof buildDisabledCommandReply>[0],
): CommandHandlerResult | null {
  if (isCommandFlagEnabled(cfg, params.configKey)) {
    return null;
  }
  return {
    shouldContinue: false,
    reply: buildDisabledCommandReply(params),
  };
}
