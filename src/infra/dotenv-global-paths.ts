import path from "node:path";
import { AsyncContext } from "../shared/async-context.js";

const utf16DotEnvPaths = new AsyncContext<Set<string>>(Symbol.for("openclaw.utf16DotEnvPaths"));

export function withUtf16DotEnvPaths<T>(run: () => T): T {
  return utf16DotEnvPaths.run(new Set(), run);
}

export function noteUtf16DotEnvPath(filePath: string): void {
  utf16DotEnvPaths.getStore()?.add(filePath);
}

export function takeUtf16DotEnvPaths(): string[] {
  const filePaths = utf16DotEnvPaths.getStore();
  const taken = [...(filePaths ?? [])];
  filePaths?.clear();
  return taken;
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
