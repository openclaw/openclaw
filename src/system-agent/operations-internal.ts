import { parseConfigSetPath, parseConfigSetValue } from "../cli/config-cli-path.js";
import type { SystemAgentOperation } from "./operation-types.js";

export const INVALID_CONFIG_SET_MESSAGE =
  "Invalid config path. Check its quoting or escaping and try again.";

export const CLI_CONFIG_FLAG_MESSAGE =
  "Chat accepts one config change at a time. Use `config set <path> <value>` or `config set-ref <path> <source> <id> provider <alias>` without CLI flags. For model sign-in, use `configure model provider <id>`. Keep keys out of chat.";

// Match only options registered by config set. Values can include unrelated
// flags for other programs, including ones that start with --provider-.
const CONFIG_SET_OPTION = new RegExp(
  String.raw`(?:^|\s)--(?:(?<builder>ref-(?:source|provider|id)|batch-(?:json|file)|expect-current-json|` +
    "provider-(?:source|allowlist|path|mode|command|arg|json-only|env|pass-env|trusted-dir|" +
    "timeout-ms|no-output-timeout-ms|max-bytes|max-output-bytes))|" +
    String.raw`expect-current-absent|(?:strict-)?json|dry-run|allow-exec|merge|replace)(?=[=\s]|$)`,
  "gu",
);

export function configWriteFlagError(
  path: string,
  value = "",
  input: "command" | "structured" = "command",
): string | undefined {
  // CLI options can precede the path, replace the value, or follow a positional
  // value. Never propose saving a preview or a reference builder as the key.
  if (path.startsWith("--")) {
    return CLI_CONFIG_FLAG_MESSAGE;
  }
  for (const option of path.matchAll(CONFIG_SET_OPTION)) {
    // A flag follows a complete path. Inside a bracket key or after an
    // escaped space the prefix alone is not a valid config path.
    try {
      parseConfigSetPath(path.slice(0, option.index));
      return CLI_CONFIG_FLAG_MESSAGE;
    } catch {
      continue;
    }
  }
  for (const option of value.matchAll(CONFIG_SET_OPTION)) {
    // A quoted string or JSON value can itself contain literal option examples.
    if (/^["'[{]/u.test(value)) {
      return parseConfigSetValue(value, false) === value ? CLI_CONFIG_FLAG_MESSAGE : undefined;
    }
    // Preserve prose like "use --dry-run to preview", regardless of how
    // many words precede the switch. A trailing switch is a CLI invocation.
    const next = value.slice(option.index + option[0].length).trimStart();
    // Structured values already have argument boundaries. An option example
    // surrounded by prose is literal, unlike a trailing builder or flag chain.
    if (input === "structured" && !value.startsWith("--") && /^[^\s"'[{]+\s+(?!--)\S/u.test(next)) {
      continue;
    }
    if (
      value.startsWith("--") ||
      option.groups?.builder ||
      !next ||
      next.startsWith("--") ||
      next.startsWith("=")
    ) {
      return CLI_CONFIG_FLAG_MESSAGE;
    }
  }
  return undefined;
}

export function isInvalidConfigSetOperation(
  operation: SystemAgentOperation,
): operation is Extract<SystemAgentOperation, { kind: "none" }> {
  return (
    operation.kind === "none" &&
    (operation.message === INVALID_CONFIG_SET_MESSAGE ||
      operation.message === CLI_CONFIG_FLAG_MESSAGE)
  );
}
