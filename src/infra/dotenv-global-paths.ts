import path from "node:path";

const utf16DotEnvPaths = new Set<string>();

export function noteUtf16DotEnvPath(filePath: string): void {
  utf16DotEnvPaths.add(filePath);
}

export function takeUtf16DotEnvPaths(): string[] {
  const filePaths = [...utf16DotEnvPaths];
  utf16DotEnvPaths.clear();
  return filePaths;
}

export function resolveGatewayDotEnvPath(
  stateEnvPath: string,
  home: string | undefined,
): string | undefined {
  if (!home || path.resolve(stateEnvPath) !== path.resolve(home, ".openclaw", ".env")) {
    return undefined;
  }
  return path.join(home, ".config", "openclaw", "gateway.env");
}
