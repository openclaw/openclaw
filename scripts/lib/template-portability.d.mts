export const TEMPLATE_ID_PATTERN: RegExp;
export function isExactSemVer(value: string): boolean;
export function isTemplatePackageManagerArtifactPinned(
  command: string,
  args: readonly string[],
  purpose: "capture" | "read",
): boolean | undefined;
export function isTemplateMcpEndpoint(url: URL): boolean;
export function hasFiveCronFields(expression: string): boolean;
