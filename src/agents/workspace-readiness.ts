import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { CheckoutPreview } from "./worktrees/checkout-preview.js";

export type AgentWorkspaceReadiness = Readonly<{
  sessionKey: string;
  preview?: Pick<
    CheckoutPreview,
    | "directory"
    | "canonicalWorkspaceDir"
    | "projectKey"
    | "prepareRead"
    | "readBuffer"
    | "readDirectory"
    | "retainRead"
    | "disposed"
  > &
    AsyncDisposable;
  waitUntilReady: (purpose?: "settle") => Promise<void>;
  assertCurrent: () => void;
  isReady?: () => boolean;
  getFailure?: () => Error | undefined;
}>;

const workspaceReadiness = resolveGlobalSingleton(
  Symbol.for("openclaw.agentWorkspaceReadiness"),
  () => new AsyncLocalStorage<AgentWorkspaceReadiness | undefined>(),
);

export function runWithAgentWorkspaceReadiness<T>(
  readiness: AgentWorkspaceReadiness | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return workspaceReadiness.run(readiness, run);
}

export function captureAgentWorkspaceReadiness(
  sessionKey?: string,
): AgentWorkspaceReadiness | undefined {
  const captured = workspaceReadiness.getStore();
  return sessionKey && captured?.sessionKey === sessionKey ? captured : undefined;
}
