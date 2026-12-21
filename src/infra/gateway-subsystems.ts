import { isTruthyEnvValue } from "./env.js";

export const gatewaySubsystems = Object.freeze({
  portals: !isTruthyEnvValue(process.env.OPENCLAW_DISABLE_PORTALS),
  nodes: !isTruthyEnvValue(process.env.OPENCLAW_DISABLE_NODES),
});
