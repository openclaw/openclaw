import path from "node:path";
import { AsyncContext } from "../shared/async-context.js";

const utf16DotEnvPaths = new AsyncContext<{ seen: Set<string>; unreported: string[] }>(
  Symbol.for("openclaw.utf16DotEnvPaths"),
);

export function withUtf16DotEnvPaths<T>(run: () => T): T {
  return utf16DotEnvPaths.run({ seen: new Set(), unreported: [] }, run);
}

export function noteUtf16DotEnvPath(filePath: string): void {
  const paths = utf16DotEnvPaths.getStore();
  if (paths && !paths.seen.has(filePath)) {
    paths.seen.add(filePath);
    paths.unreported.push(filePath);
  }
}

export function takeUtf16DotEnvPaths(): string[] {
  return utf16DotEnvPaths.getStore()?.unreported.splice(0) ?? [];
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
