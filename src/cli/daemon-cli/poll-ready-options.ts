import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import {
  consumeRootOptionToken,
  getCommandPositionalsWithRootOptions,
} from "../../infra/cli-root-options.js";
import { hasFlag } from "../argv.js";
import { parseGatewayPortOption } from "../gateway-port-option.js";

export const POLL_READY_USAGE =
  "--require-ready accepts only --port <1-65535> and --timeout <positive milliseconds>.";

export function isPollReadyCommand(path: readonly string[], argv: string[]): boolean {
  return (
    (path[0] === "gateway" || path[0] === "daemon") &&
    hasFlag(argv, "--require-ready") &&
    (path[1] === "status" ||
      getCommandPositionalsWithRootOptions(argv, {
        commandPath: [path[0]],
        booleanFlags: ["--require-ready"],
        valueFlags: ["--port", "--timeout"],
        maxPositionals: 1,
        mode: "command-path",
      })?.[0] === "status")
  );
}

export function validPollReadyNumbers(
  port: string | undefined | null,
  timeout: string | undefined | null,
): boolean {
  if (port === null || timeout === null) {
    return false;
  }
  try {
    parseGatewayPortOption(port);
  } catch {
    return false;
  }
  const ms = parseStrictPositiveInteger(timeout);
  return timeout === undefined || (ms !== undefined && ms <= 2_147_483_647);
}

export function validPollReadyArgv(argv: string[], commandPath: string[]): boolean {
  const args = argv.slice(2);
  let pathIndex = 0;
  for (let i = 0; i < args.length; i++) {
    const rootTokens = consumeRootOptionToken(args, i);
    if (rootTokens) {
      i += rootTokens - 1;
      continue;
    }
    const arg = args[i];
    if (!arg) {
      return false;
    }
    if (arg === commandPath[pathIndex]) {
      pathIndex++;
      continue;
    }
    if (pathIndex === 0 || (pathIndex === 1 && arg !== "--port" && !arg.startsWith("--port="))) {
      return false;
    }
    if (arg === "--require-ready") {
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (name !== "--port" && name !== "--timeout") {
      return false;
    }
    const value = equals < 0 ? (args[++i] ?? null) : arg.slice(equals + 1);
    if (
      !validPollReadyNumbers(
        name === "--port" ? value : undefined,
        name === "--timeout" ? value : undefined,
      )
    ) {
      return false;
    }
  }
  return pathIndex === commandPath.length;
}
