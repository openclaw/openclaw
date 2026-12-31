import type { DatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { rewriteUpdateFlagArgv } from "./argv.js";
import { isGatewayRunInvocationArgv } from "./gateway-run-argv.js";

export function resolveCliDatabaseProcessRole(rawArgv: string[]): DatabaseProcessRole {
  const argv = rewriteUpdateFlagArgv(rawArgv);
  const { primary, hasHelpOrVersion } = resolveCliArgvInvocation(argv);
  return !hasHelpOrVersion && (primary === null || isGatewayRunInvocationArgv(argv))
    ? "gateway"
    : "cli-oneshot";
}
