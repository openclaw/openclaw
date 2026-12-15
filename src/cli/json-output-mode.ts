import { withNoteOutput } from "../../packages/terminal-core/src/note-output.js";
import { loggingState } from "../logging/state.js";
import { isConfigSetJsonParseOnly } from "./config-output-mode.js";
import { resolveCliParentCommandPath } from "./parent-command-path.js";

let resolvedJsonOutputMode: boolean | null = null;
let stderrRoutingScopes = 0;
let stderrRoutingAfterScopes = false;

function setConsoleRouting(stderr: boolean): void {
  if (stderrRoutingScopes > 0) {
    stderrRoutingAfterScopes = stderr;
  }
  loggingState.forceConsoleToStderr = stderr || stderrRoutingScopes > 0;
}

const noteOutputForConsoleRouting = () =>
  loggingState.forceConsoleToStderr ? process.stderr : process.stdout;

export function hasJsonOutputFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") {
      return false;
    }
    if (arg === "--json" || arg.startsWith("--json=")) {
      return true;
    }
  }
  return false;
}

export function isJsonOutputModeActive(argv: readonly string[]): boolean {
  return (
    resolvedJsonOutputMode ??
    (hasJsonOutputFlag(argv) &&
      !(
        resolveCliParentCommandPath(argv, "config")?.[1] === "set" && isConfigSetJsonParseOnly(argv)
      ))
  );
}

export async function withConsoleLogsRoutedToStderrForJson<T>(
  argv: readonly string[],
  run: () => Promise<T>,
  options: {
    machineOutput?: boolean;
    restoreChanges?: boolean;
    retainRoutingUntilProcessExit?: boolean;
  } = {},
): Promise<T> {
  const forceStderr = hasJsonOutputFlag(argv) || options.machineOutput;
  if (!forceStderr && !options.restoreChanges) {
    return withNoteOutput(noteOutputForConsoleRouting, run);
  }
  const previousForceStderr =
    stderrRoutingScopes > 0 ? stderrRoutingAfterScopes : loggingState.forceConsoleToStderr;
  const previousEarlyRestore = loggingState.earlyConsoleRoutingRestore;
  const previousJsonOutputMode = resolvedJsonOutputMode;
  resolvedJsonOutputMode = null;
  if (forceStderr) {
    loggingState.earlyConsoleRoutingRestore = previousForceStderr;
    setConsoleRouting(true);
  }
  try {
    return await withNoteOutput(noteOutputForConsoleRouting, run);
  } finally {
    if (!options.retainRoutingUntilProcessExit) {
      setConsoleRouting(previousForceStderr);
      loggingState.earlyConsoleRoutingRestore = previousEarlyRestore;
      resolvedJsonOutputMode = previousJsonOutputMode;
    }
  }
}

export function applyResolvedCommandOutputMode(
  jsonOutputMode: boolean,
  machineOutputMode = jsonOutputMode,
): void {
  resolvedJsonOutputMode = jsonOutputMode;
  const restore = loggingState.earlyConsoleRoutingRestore;
  if (!machineOutputMode && restore !== null) {
    setConsoleRouting(restore);
  }
}

export async function withConsoleLogsRoutedToStderr<T>(run: () => Promise<T>): Promise<T> {
  if (stderrRoutingScopes++ === 0) {
    stderrRoutingAfterScopes = loggingState.forceConsoleToStderr;
  }
  loggingState.forceConsoleToStderr = true;
  try {
    return await run();
  } finally {
    if (--stderrRoutingScopes === 0) {
      loggingState.forceConsoleToStderr = stderrRoutingAfterScopes;
    }
  }
}
