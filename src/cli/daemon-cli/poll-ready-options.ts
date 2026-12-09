import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { getCommandPositionalsWithRootOptions } from "../../infra/cli-root-options.js";
import { getFlagValue, hasFlag } from "../argv.js";
import { parseGatewayPortOption } from "../gateway-port-option.js";

export const POLL_READY_USAGE =
  "--require-ready accepts only --port <1-65535> and --timeout <positive milliseconds>.";

export function isPollReadyCommand(path: readonly string[], argv: string[]): boolean {
  return (
    (path[0] === "gateway" || path[0] === "daemon") &&
    path[1] === "status" &&
    hasFlag(argv, "--require-ready")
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
  return (
    !argv.includes("--") &&
    getCommandPositionalsWithRootOptions(argv, {
      commandPath,
      booleanFlags: ["--require-ready"],
      valueFlags: ["--port", "--timeout"],
    })?.length === 0 &&
    validPollReadyNumbers(getFlagValue(argv, "--port"), getFlagValue(argv, "--timeout"))
  );
}
