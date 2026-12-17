export function createRespawnSignalEscalation(
  signalExitGraceMs: number,
  forceKillGraceMs: number,
  signalChild: (signal: "SIGTERM" | "SIGKILL") => void,
): {
  clear(): void;
  schedule(signal: NodeJS.Signals): void;
  wasSignaled(): boolean;
  resolveCloseOutcome(
    code: number | null,
    signal: NodeJS.Signals | null,
    failed: boolean,
    platform?: NodeJS.Platform,
  ): { exitCode: number; reSignal: boolean };
};
