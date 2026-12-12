export function isExactSemVer(value: string): boolean;
export function isTemplatePackageManagerArtifactPinned(
  command: string,
  args: readonly string[],
): boolean | undefined;
export function isTemplateMcpEndpoint(url: URL): boolean;
export function hasFiveCronFields(expression: string): boolean;
