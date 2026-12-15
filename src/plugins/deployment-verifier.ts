export type DeploymentVerifier = {
  readAuthenticatedApproval: (pluginId: string) =>
    | Readonly<{
        pluginId: string;
        packageName: string;
        version: string;
        root: string;
        entry: string;
        closureSha256: Uint8Array;
      }>
    | undefined;
  measureImmutableClosureSha256: (canonicalRoot: string) => Uint8Array | undefined;
};

export function getDeploymentVerifier(): DeploymentVerifier | undefined {
  return undefined;
}
