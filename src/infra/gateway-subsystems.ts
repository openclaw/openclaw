import { isTruthyEnvValue } from "./env.js";

export function resolveGatewaySubsystems(env: NodeJS.ProcessEnv) {
  return Object.freeze({
    portals: !isTruthyEnvValue(env.OPENCLAW_DISABLE_PORTALS),
  });
}

export const gatewaySubsystems = resolveGatewaySubsystems(process.env);
