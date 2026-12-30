import type { RelayDebugger } from "./relay-debugger.js";

export function isOwnExtensionUrl(value: unknown): boolean;
export function assertExtensionOriginCommand(
  method: string,
  params?: Record<string, unknown>,
): void;
export function registerExtensionOriginBarrier(params: {
  debuggerOwner: Pick<RelayDebugger, "detachForExtensionNavigation">;
}): void;
