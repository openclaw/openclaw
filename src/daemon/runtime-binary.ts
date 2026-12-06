const NODE_VERSIONED_PATTERN = /^node(?:-\d+|\d+)(?:\.\d+)*(?:\.exe)?$/;

function executableBasename(execPath: string): string {
  const trimmed = execPath.trim().replace(/^["']|["']$/g, "");
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const basename = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
  return basename.trim().toLowerCase();
}

export function isNodeRuntime(execPath: string): boolean {
  const base = executableBasename(execPath);
  return /^node(?:js)?(?:\.exe)?$/.test(base) || NODE_VERSIONED_PATTERN.test(base);
}

export function isBunRuntime(execPath: string): boolean {
  const base = executableBasename(execPath);
  return base === "bun" || base === "bun.exe";
}

const RUNTIME_MODULE_OPTIONS = new Set([
  "-r",
  "--preload",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--test-reporter",
  "--test-global-setup",
]);
const RUNTIME_VALUE_OPTIONS = new Set([
  ...RUNTIME_MODULE_OPTIONS,
  "-C",
  "--env-file",
  "--env-file-if-exists",
  "--tsconfig",
  "--cwd",
  "--conditions",
  "--icu-data-dir",
  "--openssl-config",
  "--title",
  "--disable-warning",
  "--disable-proto",
  "--cpu-prof-name",
  "--max-old-space-size",
  "--max-semi-space-size",
]);
const RUNTIME_BOOLEAN_OPTIONS = new Set([
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--expose-gc",
  "--jitless",
  "--no-opt",
  "--experimental-strip-types",
  "--watch",
  "--no-warnings",
  "--trace-uncaught",
  "--bun",
]);

// Shell inline-command flags carry script *source*, not a host path. Mirrors the
// POSIX/nushell flag sets in src/infra/shell-inline-command.ts. The workspace
// argv guard must not realpath() that source: a long no-op such as `bash -lc
// ": <260 chars>/y"` otherwise fails with ENAMETOOLONG before the shell starts.
const SHELL_INLINE_COMMAND_FLAGS = new Set([
  "-c",
  "-lc",
  "--command",
  "--commands",
  "--cmdline",
]);
const NUSHELL_INLINE_COMMAND_FLAGS = new Set(["-e", "--execute"]);

/** Basenames whose `-c`/`-lc` operands are inline source rather than script paths. */
function isInlineCapableShell(execPath: string): "posix" | "nushell" | null {
  const base = executableBasename(execPath);
  if (base === "nu" || base === "nu.exe") {
    return "nushell";
  }
  // bash/sh/zsh/dash/ksh/mksh/yash/fish all accept inline command strings.
  // Keep the set explicit so unrelated binaries never gain a source exemption.
  if (/^(?:bash|sh|zsh|dash|ksh|mksh|yash|fish)(?:\.exe)?$/.test(base)) {
    return "posix";
  }
  return null;
}

/**
 * Locate a shell's inline-command source operand. Returns the argv index of the
 * script text, or null when argv is not an inline shell invocation. Only the
 * exact source token is exempted; script-file and positional path operands
 * stay subject to workspace confinement.
 */
function resolveShellInlineSourceIndex(args: readonly string[]): number | null {
  const shell = isInlineCapableShell(args[0] ?? "");
  if (!shell) {
    return null;
  }
  const flags = shell === "nushell" ? NUSHELL_INLINE_COMMAND_FLAGS : SHELL_INLINE_COMMAND_FLAGS;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      return null;
    }
    if (flags.has(arg)) {
      // Inline source is the next token (may be absent for a no-arg probe).
      return index + 1 < args.length ? index + 1 : null;
    }
    // Combined short flags, e.g. `bash -lc "<script>"` or `bash -xc "<script>"`:
    // the trailing `c` consumes the following token as inline source.
    if (arg.startsWith("-") && !arg.startsWith("--") && /^[A-Za-z]*c$/.test(arg.slice(1))) {
      return index + 1 < args.length ? index + 1 : null;
    }
    // A non-option token before any inline flag is a script file; stop scanning
    // so later positional path operands are never mistaken for source.
    if (!arg.startsWith("-")) {
      return null;
    }
  }
  return null;
}

/** One runtime walk locates the script, eval source, and possible artifact operands. */
export function resolveRuntimeScriptPosition(args: readonly string[]): {
  position: number | { kind: "not-runtime" | "other" } | { kind: "unclassified"; reason: string };
  operands: Array<{ value: string; module: boolean }>;
  sourceIndices: number[];
} {
  const operands: Array<{ value: string; module: boolean }> = [];
  const executable = args[0] ?? "";
  const basename = executable.replaceAll("\\", "/").trim().toLowerCase().split("/").at(-1);
  const bun = isBunRuntime(executable);
  const tsx = basename === "tsx" || basename === "tsx.cmd";
  let pendingSubcommand: "run" | "watch" | undefined = bun ? "run" : tsx ? "watch" : undefined;
  let unresolved: { kind: "unclassified"; reason: string } | undefined;
  const sourceIndices: number[] = [];
  if (!isNodeRuntime(executable) && !bun && !tsx) {
    // Inline shell source is argv text, not a path. Exempt only the exact source
    // token so `assertWorkspaceArgv` still confines script files and path args.
    const shellSourceIndex = resolveShellInlineSourceIndex(args);
    if (shellSourceIndex !== null) {
      sourceIndices.push(shellSourceIndex);
    }
    return { position: { kind: "not-runtime" }, operands, sourceIndices };
  }
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      if (!unresolved) {
        return {
          position: sourceIndices.length === 0 && args[index + 1] ? index + 1 : { kind: "other" },
          operands,
          sourceIndices,
        };
      }
      operands.push(...args.slice(index + 1).map((value) => ({ value, module: false })));
      break;
    }
    if (arg === "-e" || arg === "-p" || /^--(?:eval|print|run)(?:=|$)/.test(arg)) {
      if (!arg.includes("=")) {
        index++;
      }
      sourceIndices.push(index);
      continue;
    }
    const equals = arg.indexOf("=");
    const option = equals < 0 ? arg : arg.slice(0, equals);
    if (arg.startsWith("-r") && !arg.startsWith("--") && arg.length > 2) {
      operands.push({ value: arg.slice(2), module: true });
    } else if (RUNTIME_VALUE_OPTIONS.has(option)) {
      const value = equals < 0 ? (args[++index] ?? "") : arg.slice(equals + 1);
      // These reporters have been built in since Node introduced --test-reporter.
      const builtinReporter =
        !bun && option === "--test-reporter" && /^(?:dot|spec|tap)$/.test(value);
      if (
        RUNTIME_MODULE_OPTIONS.has(option) &&
        !builtinReporter &&
        (!bun || option !== "--loader")
      ) {
        operands.push({ value, module: true });
      }
    } else if (arg.startsWith("-")) {
      // A negated spelling proves a boolean; its absence never proves a value option.
      const negated = `--no-${option.replace(/^--(?:no-)?/, "")}`;
      const nodeOption = !bun && process.allowedNodeEnvironmentFlags.has(option);
      const knownBoolean =
        RUNTIME_BOOLEAN_OPTIONS.has(option) ||
        (bun && (option === "--hot" || option === "--no-install")) ||
        (nodeOption && process.allowedNodeEnvironmentFlags.has(negated));
      if (sourceIndices.length === 0 && !knownBoolean && !/^--[^=]+=/.test(arg)) {
        unresolved ??= { kind: "unclassified", reason: `unsupported runtime option ${arg}` };
      }
      if (equals >= 0 && !knownBoolean && !nodeOption) {
        operands.push({ value: arg.slice(equals + 1), module: true });
      }
    } else if (sourceIndices.length === 0 && arg === pendingSubcommand) {
      pendingSubcommand = undefined;
    } else if (sourceIndices.length === 0) {
      if (!unresolved) {
        return { position: index, operands, sourceIndices };
      }
      pendingSubcommand = undefined;
      operands.push({ value: arg, module: false });
    } else {
      break;
    }
  }
  return {
    position: unresolved ?? { kind: "other" },
    operands,
    sourceIndices: unresolved ? [] : sourceIndices,
  };
}
