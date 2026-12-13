import path from "node:path";

export function resolveGatewayDotEnvPath(
  stateEnvPath: string,
  home: string | undefined,
): string | undefined {
  if (!home || path.resolve(stateEnvPath) !== path.resolve(home, ".openclaw", ".env")) {
    return undefined;
  }
  return path.join(home, ".config", "openclaw", "gateway.env");
}
