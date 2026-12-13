export function runtimeWebSecretOwnerId(kind: "search" | "fetch", providerId: string): string {
  return `web-${kind}:${providerId}`;
}
