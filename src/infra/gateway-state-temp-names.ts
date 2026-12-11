/**
 * Top-level `<stateDir>/tmp` directories a Gateway writes once per process and keeps using for its
 * lifetime: the agent `openclaw` and `git` launchers (openclaw-cli-shim.ts) and the node workspace
 * transfer root (node-workspace-transfer-service.ts). Their owners recreate them only at startup.
 */
const gatewayStateTempNames: ReadonlySet<string> = new Set([
  "agent-cli",
  "agent-git",
  "node-workspace-transfer",
]);

export function isGatewayStateTempName(name: string): boolean {
  return gatewayStateTempNames.has(name);
}
