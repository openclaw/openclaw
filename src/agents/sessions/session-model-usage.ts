import type { Usage } from "@openclaw/ai";
import { createSessionManagerRuntimeRegistry } from "../agent-hooks/session-manager-runtime-registry.js";

export type SessionModelUsageSink = (usage: Usage) => void;

const sinkBySessionManager = createSessionManagerRuntimeRegistry<SessionModelUsageSink>();

export function recordSessionModelUsage(sessionManager: unknown, usage: Usage): boolean {
  const sink = sinkBySessionManager.get(sessionManager);
  if (!sink) {
    return false;
  }
  sink(usage);
  return true;
}

export function setSessionModelUsageSink(
  sessionManager: unknown,
  sink: SessionModelUsageSink | null,
): void {
  sinkBySessionManager.set(sessionManager, sink);
}
