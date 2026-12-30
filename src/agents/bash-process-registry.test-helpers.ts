import {
  createProcessSession,
  type ProcessSession,
  resolveProcessCleanupMs,
} from "./bash-process-registry.js";

export function createProcessSessionFixture(params: {
  id: string;
  command?: string;
  startedAt?: number;
  cwd?: string;
  maxOutputChars?: number;
  pendingMaxOutputChars?: number;
  cleanupMs?: number;
  backgrounded?: boolean;
  pid?: number;
  cursorKeyMode?: ProcessSession["cursorKeyMode"];
}): ProcessSession {
  const session = createProcessSession({
    id: params.id,
    command: params.command ?? "test",
    cleanupMs: resolveProcessCleanupMs(params.cleanupMs),
    startedAt: params.startedAt ?? Date.now(),
    cwd: params.cwd ?? "/tmp",
    maxOutputChars: params.maxOutputChars ?? 10_000,
    pendingMaxOutputChars: params.pendingMaxOutputChars ?? 30_000,
    totalOutputChars: 0,
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    pendingOutputDropped: false,
    exited: false,
    exitCode: undefined,
    exitSignal: undefined,
    truncated: false,
    backgrounded: params.backgrounded ?? false,
    cursorKeyMode: params.cursorKeyMode ?? "normal",
    notifyOnExit: true,
    notifyOnExitEmptySuccess: true,
    notifySessionTarget: { sessionId: "origin", generation: "origin" },
  });
  if (params.pid !== undefined) {
    session.pid = params.pid;
  }
  return session;
}
