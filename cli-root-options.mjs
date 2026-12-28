/** CLI token that stops root option scanning and leaves following args positional. */
export const FLAG_TERMINATOR = "--";

const ROOT_BOOLEAN_FLAGS = new Set(["--dev", "--no-color"]);
export const ROOT_VALUE_FLAGS = new Set(["--profile", "--log-level", "--container"]);

/** Returns whether a token can be consumed as a root option value. */
export function isValueToken(arg) {
  if (!arg || arg === FLAG_TERMINATOR) {
    return false;
  }
  if (!arg.startsWith("-")) {
    return true;
  }
  return /^-\d+(?:\.\d+)?$/.test(arg);
}

/** Count root-option tokens conservatively for route matching. */
export function consumeRootOptionToken(args, index) {
  const arg = args[index];
  if (!arg) {
    return 0;
  }
  if (ROOT_BOOLEAN_FLAGS.has(arg)) {
    return 1;
  }
  if (
    arg.startsWith("--profile=") ||
    arg.startsWith("--log-level=") ||
    arg.startsWith("--container=")
  ) {
    return 1;
  }
  if (ROOT_VALUE_FLAGS.has(arg)) {
    return isValueToken(args[index + 1]) ? 2 : 1;
  }
  return 0;
}

/** Consume required root values by their Commander role before startup policy is selected. */
export function consumeRootCommandOptionToken(args, index) {
  return consumeKnownOptionToken(args, index, ROOT_BOOLEAN_FLAGS, ROOT_VALUE_FLAGS, "command-path");
}

/** Read positional command tokens while accepting root options at any pre-terminator position. */
export function getRootOptionAwareCommandPath(argv, depth) {
  const args = argv.slice(2);
  const path = [];
  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      break;
    }
    if (!literal && arg === FLAG_TERMINATOR) {
      // A leading terminator still leaves a command to discover; later operands belong to callers.
      if (path.length > 0) {
        break;
      }
      literal = true;
      continue;
    }
    const consumed = literal ? 0 : consumeRootCommandOptionToken(args, index);
    if (consumed > 0) {
      index += consumed - 1;
      continue;
    }
    if (!literal && arg.startsWith("-")) {
      continue;
    }
    path.push(arg);
    if (path.length >= depth) {
      break;
    }
  }
  return path;
}

export function rewriteUpdateFlagArgv(argv) {
  // Preserve the old root --update spelling by rewriting before Commander registration.
  // Only rewrite --update while scanning the root-option prefix; once a command
  // or `--` appears, later --update tokens belong to that command's arguments.
  const updateIndex = argv.indexOf("--update");
  if (updateIndex === -1) {
    return argv;
  }

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg === FLAG_TERMINATOR) {
      return argv;
    }
    if (i === updateIndex) {
      // Old runtimes reach this through Node recovery; avoid newer array helpers.
      return [...argv.slice(0, updateIndex), "update", ...argv.slice(updateIndex + 1)];
    }
    const consumed = consumeRootOptionToken(argv, i);
    if (consumed > 0) {
      i += consumed - 1;
      continue;
    }
    if (!arg.startsWith("-")) {
      return argv;
    }
  }
  return argv;
}

/** Launchers choose their signal budget before the CLI parses, so accept both spellings. */
export function isUpdateCommandArgv(argv) {
  return getRootOptionAwareCommandPath(rewriteUpdateFlagArgv(argv), 1)[0] === "update";
}

export function consumeKnownOptionToken(args, index, booleanFlags, valueFlags, mode) {
  const arg = args[index];
  if (!arg || arg === FLAG_TERMINATOR || !arg.startsWith("-")) {
    return 0;
  }

  const equalsIndex = arg.indexOf("=");
  const flag = equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
  if (booleanFlags.has(flag)) {
    return equalsIndex === -1 ? 1 : 0;
  }
  if (!valueFlags.has(flag)) {
    // Commander accepts an attached operand on a declared short value option.
    if (mode === "command-path" && arg.length > 2 && valueFlags.has(arg.slice(0, 2))) {
      return 1;
    }
    return 0;
  }
  if (equalsIndex !== -1) {
    return mode === "command-path" || arg.slice(equalsIndex + 1).trim() ? 1 : 0;
  }
  // Required Commander values include empty strings, flag-looking tokens, and `--`.
  // Discovery must consume them before choosing startup policy; routes still validate values.
  if (mode === "command-path") {
    return args[index + 1] !== undefined ? 2 : 0;
  }
  return isValueToken(args[index + 1]) ? 2 : 0;
}

/** Parse command positionals while consuming known root and command options. */
export function getCommandPositionalsWithRootOptions(argv, options) {
  return parseCommandArgsWithRootOptions(argv, options, false);
}

// The loader-free launcher and the command parser must consume agent's parent
// options identically before deciding who owns signal delivery for an exec.
const AGENT_PARENT_OPTIONS = {
  booleanFlags: ["--local", "--deliver", "--json"],
  valueFlags: [
    "-m",
    "--message",
    "--message-file",
    "-t",
    "--to",
    "--session-key",
    "--session-id",
    "--agent",
    "--model",
    "--thinking",
    "--verbose",
    "--channel",
    "--reply-to",
    "--reply-channel",
    "--reply-account",
    "--timeout",
  ],
  mode: "command-path",
};
// The standalone launcher runs before Commander loads. A required exec option
// consumes its next token even when that token is --help or the terminator.
const AGENT_EXEC_VALUE_FLAGS = new Set([
  "--message-file",
  "--cwd",
  "--state-dir",
  "--config",
  "--config-override",
  "--model",
  "--code-mode",
  "--thinking",
  "--fallback",
  "--timeout",
]);

export function getAgentSubcommand(argv) {
  return getCommandPositionalsWithRootOptions(argv, {
    ...AGENT_PARENT_OPTIONS,
    commandPath: ["agent"],
    maxPositionals: 1,
  })?.[0];
}

export function getAgentExecOutputMode(argv) {
  let mode = "text";
  const tail = parseCommandArgsWithRootOptions(
    argv,
    { ...AGENT_PARENT_OPTIONS, commandPath: ["agent", "exec"] },
    true,
    (option) => {
      if (option === "--json") {
        mode = "json";
      }
    },
  );
  if (!tail) {
    return undefined;
  }
  for (let index = 0; index < tail.length; index++) {
    const token = tail[index];
    if (token === FLAG_TERMINATOR) {
      break;
    }
    if (AGENT_EXEC_VALUE_FLAGS.has(token)) {
      index++;
    } else if (token === "-h" || token === "--help") {
      return undefined;
    } else if (token === "--json") {
      mode = "json";
    }
  }
  return mode;
}

export function isAgentExecCommandArgv(argv) {
  return getAgentExecOutputMode(argv) !== undefined;
}

export function isLocalAgentExecCommandArgv(argv, env = process.env) {
  if (!isAgentExecCommandArgv(argv)) {
    return false;
  }
  if (env.OPENCLAW_CLI_CONTAINER_BYPASS === "1") {
    return true;
  }
  // The container runtime stays in its caller's foreground group. The CLI in the
  // selected container owns the one-shot worker and its cleanup acknowledgements.
  const selected = parseCliContainerArgs(argv);
  return selected.ok && !(selected.container || env.OPENCLAW_CONTAINER?.trim());
}

export function scanCliRootOptions(argv, visit) {
  if (argv.length < 2) {
    return { ok: true, argv: argv.slice() };
  }

  const out = argv.slice(0, 2);
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === FLAG_TERMINATOR) {
      out.push(arg, ...args.slice(i + 1));
      break;
    }

    const visited = visit({ arg, args, index: i, out });
    if (visited.kind === "error") {
      return { ok: false, error: visited.error };
    }
    if (visited.kind === "handled") {
      if (visited.consumedNext) {
        i += 1;
      }
      continue;
    }

    const consumedRootOption = consumeRootOptionToken(args, i);
    if (consumedRootOption > 0) {
      out.push(...args.slice(i, i + consumedRootOption));
      i += consumedRootOption - 1;
      continue;
    }

    out.push(arg);
  }

  return { ok: true, argv: out };
}

export function takeCliRootOptionValue(raw, next) {
  const equals = raw.indexOf("=");
  if (equals >= 0) {
    return { value: raw.slice(equals + 1).trim() || null, consumedNext: false };
  }
  const consumedNext = isValueToken(next);
  return { value: (consumedNext && next.trim()) || null, consumedNext };
}

export function parseCliContainerArgs(argv) {
  let container = null;

  const scanned = scanCliRootOptions(argv, ({ arg, args, index }) => {
    if (arg === "--container" || arg.startsWith("--container=")) {
      const next = args[index + 1];
      const { value, consumedNext } = takeCliRootOptionValue(arg, next);
      if (!value) {
        return { kind: "error", error: "--container requires a value" };
      }
      container = value;
      return { kind: "handled", consumedNext };
    }
    return { kind: "pass" };
  });

  return scanned.ok ? { ok: true, container, argv: scanned.argv } : scanned;
}

/** Preserve the leaf's raw arguments after consuming its root and parent options. */
export function getCommandArgsWithRootOptions(argv, options) {
  return parseCommandArgsWithRootOptions(argv, options, true);
}

function parseCommandArgsWithRootOptions(argv, options, returnTail, onCommandOption) {
  const args = argv.slice(2);
  const booleanFlags = new Set(options.booleanFlags ?? []);
  const valueFlags = new Set(options.valueFlags ?? []);
  const positionals = [];
  let commandIndex = 0;
  let literal = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      break;
    }
    if (!literal && arg === FLAG_TERMINATOR) {
      if (options.mode !== "command-path") {
        break;
      }
      literal = true;
      continue;
    }
    const rootConsumed = literal
      ? 0
      : options.mode === "command-path"
        ? consumeRootCommandOptionToken(args, index)
        : consumeRootOptionToken(args, index);
    if (rootConsumed > 0) {
      index += rootConsumed - 1;
      continue;
    }
    if (!literal && arg.startsWith("-")) {
      const optionConsumed = consumeKnownOptionToken(
        args,
        index,
        booleanFlags,
        valueFlags,
        options.mode,
      );
      if (optionConsumed === 0 || commandIndex === 0) {
        return null;
      }
      onCommandOption?.(arg);
      index += optionConsumed - 1;
      continue;
    }
    if (commandIndex < options.commandPath.length) {
      if (arg !== options.commandPath[commandIndex]) {
        return null;
      }
      commandIndex += 1;
      if (returnTail && commandIndex === options.commandPath.length) {
        const tail = args.slice(index + 1);
        // A downstream parser must not reactivate flags after an earlier literal boundary.
        return literal ? [FLAG_TERMINATOR, ...tail] : tail;
      }
      continue;
    }
    positionals.push(arg);
    if (positionals.length === options.maxPositionals) {
      return positionals;
    }
  }

  return commandIndex < options.commandPath.length ? null : positionals;
}
