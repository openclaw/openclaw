import { expectDefined } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { splitShellArgs } from "../utils/shell-argv.js";
import { buildCommandPayloadArgvCandidates } from "./command-analysis/risks.js";
import {
  CommandExplanationWorkLimitError,
  explainShellCommand,
} from "./command-explainer/extract.js";
import {
  CommandExplanationParseTimeoutError,
  CommandExplanationSourceSizeLimitError,
  CommandExplanationUnsupportedControlCharacterError,
} from "./command-explainer/tree-sitter-runtime.js";
import type { CommandExplanation } from "./command-explainer/types.js";

type UnsafeExecControlShellCommandKind =
  | "ambiguous-command"
  | "approve"
  | "channel-login"
  | "incomplete-analysis"
  | "parser-failure"
  | "unsupported-control-character";

type ExecControlShellCommandContext = {
  platform?: string | null;
};

function isExecApprovalShellCommand(raw: string): boolean {
  return /^\/approve(?:@[^\s]+)?\s+([A-Za-z0-9][A-Za-z0-9._:-]*)\s+(allow-once|allow-always|always|deny)\b/i.test(
    raw.trimStart(),
  );
}

function normalizeCommandBaseName(token: string | undefined): string {
  if (!token) {
    return "";
  }
  const base = normalizeLowercaseStringOrEmpty(token.split(/[\\/]/u).at(-1));
  return base.replace(/\.(?:cmd|exe)$/u, "");
}

function stripOpenClawPackageRunner(argv: string[]): string[] {
  const commandName = normalizeCommandBaseName(argv[0]);
  if (commandName === "openclaw") {
    return argv;
  }
  if (
    (commandName === "pnpm" || commandName === "npm" || commandName === "yarn") &&
    normalizeCommandBaseName(argv[1]) === "openclaw"
  ) {
    return argv.slice(1);
  }
  if (
    (commandName === "pnpm" || commandName === "npm" || commandName === "yarn") &&
    (argv[1] === "exec" || argv[1] === "dlx" || argv[1] === "run") &&
    normalizeCommandBaseName(argv[2]) === "openclaw"
  ) {
    return argv.slice(2);
  }
  if (commandName === "npx" || commandName === "bunx") {
    let idx = 1;
    while (idx < argv.length) {
      const token = expectDefined(argv[idx], "argv entry at idx");
      if (token === "--") {
        idx += 1;
        break;
      }
      if (!token.startsWith("-") || token === "-") {
        break;
      }
      idx += 1;
      if ((token === "-p" || token === "--package") && idx < argv.length) {
        idx += 1;
      }
    }
    if (normalizeCommandBaseName(argv[idx]) === "openclaw") {
      return argv.slice(idx);
    }
  }
  return argv;
}

function parseOpenClawChannelsLoginShellCommand(raw: string): boolean {
  const argv = splitShellArgs(raw);
  if (!argv) {
    return false;
  }
  const openclawArgv = stripOpenClawPackageRunner(argv);
  return (
    normalizeCommandBaseName(openclawArgv[0]) === "openclaw" &&
    (openclawArgv[1] === "channels" || openclawArgv[1] === "channel") &&
    openclawArgv[2] === "login"
  );
}

function isShellBoundaryWhitespace(charCode: number): boolean {
  return charCode === 0x20 || charCode === 0x09 || charCode === 0x0a;
}

function trimShellBoundaryWhitespace(command: string): string {
  let start = 0;
  let end = command.length;
  while (start < end && isShellBoundaryWhitespace(command.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isShellBoundaryWhitespace(command.charCodeAt(end - 1))) {
    end -= 1;
  }
  return command.slice(start, end);
}

export async function detectUnsafeExecControlShellCommand(
  command: string,
  context: ExecControlShellCommandContext = {},
): Promise<UnsafeExecControlShellCommandKind | null> {
  const windows = normalizeLowercaseStringOrEmpty(context.platform).startsWith("win");
  const inspectionCommand = windows ? command.replaceAll("\r\n", "\n") : command;
  const rawCommand = trimShellBoundaryWhitespace(inspectionCommand);
  let explanation: CommandExplanation;
  try {
    explanation = await explainShellCommand(rawCommand, { allowLiteralControlArguments: !windows });
  } catch (error) {
    if (
      error instanceof CommandExplanationWorkLimitError ||
      error instanceof CommandExplanationParseTimeoutError ||
      error instanceof CommandExplanationSourceSizeLimitError
    ) {
      return "incomplete-analysis";
    }
    if (error instanceof CommandExplanationUnsupportedControlCharacterError) {
      return "unsupported-control-character";
    }
    return "parser-failure";
  }
  const commands = [...explanation.topLevelCommands, ...explanation.nestedCommands];
  const argvCandidates = commands.flatMap((step) => buildCommandPayloadArgvCandidates(step.argv));
  if (!explanation.ok) {
    argvCandidates.push(
      ...normalizeStringEntries(rawCommand.split(/\r?\n/)).flatMap((line) => {
        const argv = splitShellArgs(line);
        return argv ? buildCommandPayloadArgvCandidates(argv) : [[line]];
      }),
    );
  }
  const controlCandidates = uniqueStrings(argvCandidates.map((argv) => argv.join(" ")));
  for (const candidate of controlCandidates) {
    if (isExecApprovalShellCommand(candidate)) {
      return "approve";
    }
    if (parseOpenClawChannelsLoginShellCommand(candidate)) {
      return "channel-login";
    }
  }
  if (
    explanation.risks.some((risk) => risk.kind === "ambiguous-token-separator") &&
    (!windows || explanation.nestedCommands.some((step) => step.context === "wrapper-payload"))
  ) {
    return "ambiguous-command";
  }
  return null;
}

function rejectIncompleteCommandAnalysis(
  unsafeKind: UnsafeExecControlShellCommandKind | null,
): void {
  if (unsafeKind === "ambiguous-command") {
    throw new Error(
      "exec cannot inspect ambiguous shell command boundaries. Quote literal arguments or run separate commands.",
    );
  }
  if (unsafeKind === "incomplete-analysis") {
    throw new Error(
      "exec cannot run a shell command that exceeds the command explanation work limit: it is longer than 131,072 characters, nests more than two shell wrappers such as bash -c, or is too complex to inspect. Split or simplify the command, or write large content with a file tool or script file.",
    );
  }
  if (unsafeKind === "unsupported-control-character") {
    throw new Error(
      "exec cannot run a shell command containing unsupported control characters: a raw carriage return, vertical tab, or form feed that the command inspector cannot verify as literal argument data. Remove them, convert CRLF line endings to LF (Windows hosts accept CRLF), or write the bytes as escape sequences such as printf '\\r'.",
    );
  }
  if (unsafeKind === "parser-failure") {
    throw new Error(
      "exec cannot inspect this shell command because the Bash command parser failed to load or to parse it, and exec does not run commands it cannot inspect. The next exec call retries loading the parser. If only this command fails, simplify it. If every command fails, restart OpenClaw, then reinstall or update it if that does not help.",
    );
  }
}

export async function rejectUnsafeExecControlShellCommand(
  command: string,
  host: "gateway" | "node" | "sandbox" | ExecControlShellCommandContext = "sandbox",
  onDenied?: () => void,
): Promise<void> {
  if (host === "node") {
    return;
  }
  const unsafeKind = await detectUnsafeExecControlShellCommand(command, {
    ...(typeof host === "object"
      ? host
      : { platform: host === "gateway" ? process.platform : null }),
  });
  if (unsafeKind !== null) {
    onDenied?.();
  }
  rejectIncompleteCommandAnalysis(unsafeKind);
  if (unsafeKind === "approve") {
    throw new Error(
      [
        "exec cannot run /approve commands.",
        "Show the /approve command to the user as chat text, or route it through the approval command handler instead of shell execution.",
      ].join(" "),
    );
  }
  if (unsafeKind === "channel-login") {
    throw new Error(
      [
        "exec cannot run interactive OpenClaw channel login commands.",
        "Run `openclaw channels login` in a terminal on the gateway host, or use the channel-specific login agent tool when available (for WhatsApp: `whatsapp_login`).",
      ].join(" "),
    );
  }
}
