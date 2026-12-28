import type { ChildProcess } from "node:child_process";

export const CLI_PARENT_BOUND_PRELOAD: string;
export const CLI_RESPAWN_PARENT_ENV: string;
export function getCliParentPid(): number | undefined;
export function publishAgentExecCleanupDeadline(deadline: number): void;
export function createAgentExecLauncherBackstop(
  child: ChildProcess,
  graceMs: number,
  expire: () => void,
  forward?: boolean,
): { start(): void; dispose(): void };
export function isAgentExecParentSignal(message: unknown): boolean;
export function forwardAgentExecSignal(child: ChildProcess, signal: NodeJS.Signals): void;
export function bindAgentExecParentSignals(
  receive: (signal: "SIGINT" | "SIGTERM") => void,
): () => void;
export function requestCliParentTermination(signal?: () => void): void;
export function watchCliRespawnParent(): void;
