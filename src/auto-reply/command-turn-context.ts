import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type CommandTurnKind = "native" | "text-slash" | "normal";
type CommandTurnSource = "native" | "text" | "message";

export type CommandTurnContext = {
  commandName?: string;
  body?: string;
} & (
  | { kind: "native"; source: "native"; authorized: boolean }
  | { kind: "text-slash"; source: "text"; authorized: boolean }
  | { kind: "normal"; source: "message"; authorized: false }
);

export type CommandTurnContextInput = {
  CommandTurn?: unknown;
  CommandSource?: unknown;
  CommandAuthorized?: unknown;
  CommandBody?: unknown;
  BodyForCommands?: unknown;
  RawBody?: unknown;
  Body?: unknown;
  commandText?: unknown;
  rawText?: unknown;
  BotUsername?: unknown;
};

export function resolveCommandBody(input: CommandTurnContextInput): string | undefined {
  if (typeof input.commandText === "string") {
    return input.commandText;
  }
  return (
    normalizeOptionalString(input.CommandBody) ??
    normalizeOptionalString(input.BodyForCommands) ??
    normalizeOptionalString(input.RawBody) ??
    normalizeOptionalString(input.Body)
  );
}

function parseCommandName(body: string | undefined): string | undefined {
  if (!body?.startsWith("/")) {
    return undefined;
  }
  const name = body.slice(1).split(/\s+/, 1)[0]?.split("@", 1)[0];
  return normalizeOptionalString(name);
}

export function commandTurnKindToSource(kind: CommandTurnKind): CommandTurnSource {
  return kind === "native" ? "native" : kind === "text-slash" ? "text" : "message";
}

function normalizeCommandTurnKind(value: unknown): CommandTurnKind | undefined {
  return value === "native" || value === "text-slash" || value === "normal" ? value : undefined;
}

function normalizeCommandTurnSource(value: unknown): CommandTurnSource | undefined {
  return value === "native" || value === "text" || value === "message" ? value : undefined;
}

export function createCommandTurnContext(
  source: CommandTurnSource,
  input: {
    authorized: boolean;
    commandName?: string;
    body?: string;
  },
): CommandTurnContext {
  const identity: CommandTurnContext =
    source === "native"
      ? { kind: "native", source: "native", authorized: input.authorized }
      : source === "text"
        ? { kind: "text-slash", source: "text", authorized: input.authorized }
        : { kind: "normal", source: "message", authorized: false };
  return {
    ...identity,
    commandName: input.commandName,
    body: input.body,
  };
}

function normalizeExplicitCommandTurn(
  value: unknown,
  input: CommandTurnContextInput,
): CommandTurnContext | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const kind = normalizeCommandTurnKind(record.kind);
  const source =
    normalizeCommandTurnSource(record.source) ?? (kind ? commandTurnKindToSource(kind) : undefined);
  if (kind && source && commandTurnKindToSource(kind) !== source) {
    return undefined;
  }
  if (!source) {
    return undefined;
  }
  const body = normalizeOptionalString(record.body) ?? resolveCommandBody(input);
  return createCommandTurnContext(source, {
    authorized:
      typeof record.authorized === "boolean" ? record.authorized : input.CommandAuthorized === true,
    commandName: normalizeOptionalString(record.commandName) ?? parseCommandName(body),
    body,
  });
}

export function resolveCommandTurnContext(input: CommandTurnContextInput): CommandTurnContext {
  const explicit = normalizeExplicitCommandTurn(input.CommandTurn, input);
  if (explicit) {
    return explicit;
  }
  const source = normalizeCommandTurnSource(input.CommandSource) ?? "message";
  const body = resolveCommandBody(input);
  return createCommandTurnContext(source, {
    authorized: input.CommandAuthorized === true,
    commandName: parseCommandName(body),
    body,
  });
}

export function isNativeCommandTurn(commandTurn: CommandTurnContext | undefined): boolean {
  return commandTurn?.kind === "native";
}

export function isTextSlashCommandTurn(commandTurn: CommandTurnContext | undefined): boolean {
  return commandTurn?.kind === "text-slash";
}

export function isAuthorizedTextSlashCommandTurn(
  commandTurn: CommandTurnContext | undefined,
): boolean {
  return commandTurn?.kind === "text-slash" && commandTurn.authorized;
}

export function isExplicitCommandTurn(commandTurn: CommandTurnContext | undefined): boolean {
  return (
    commandTurn?.kind === "native" || (commandTurn?.kind === "text-slash" && commandTurn.authorized)
  );
}

export function isExplicitFollowupCommandTurn(input: CommandTurnContextInput): boolean {
  const turn = resolveCommandTurnContext(input);
  return (
    turn.kind !== "normal" && turn.authorized && turn.commandName?.toLowerCase() === "followup"
  );
}

export function resolveCommandTurnTargetSessionKey(
  input: Omit<CommandTurnContextInput, "CommandTurn" | "rawText" | "BotUsername"> & {
    CommandTurn?: CommandTurnContext;
    CommandTargetSessionKey?: unknown;
  },
): string | undefined {
  const commandTurn = resolveCommandTurnContext(input);
  const isExplicitTextContinuation =
    isAuthorizedTextSlashCommandTurn(commandTurn) &&
    (commandTurn.commandName?.toLowerCase() === "steer" ||
      commandTurn.commandName?.toLowerCase() === "tell" ||
      commandTurn.commandName?.toLowerCase() === "followup");
  if (!isNativeCommandTurn(commandTurn) && !isExplicitTextContinuation) {
    return undefined;
  }
  return normalizeOptionalString(input.CommandTargetSessionKey);
}
