import os from "node:os";

export function createRespawnSignalEscalation(signalExitGraceMs, forceKillGraceMs, signalChild) {
  let signalExitTimer;
  let signalForceKillTimer;
  let firstForwardedSignal = null;
  let hardKillBackstopStarted = false;
  return {
    clear() {
      clearTimeout(signalExitTimer);
      clearTimeout(signalForceKillTimer);
      signalExitTimer = signalForceKillTimer = undefined;
    },
    schedule(signal) {
      firstForwardedSignal ??= signal;
      if (signalExitTimer) {
        return;
      }
      signalExitTimer = setTimeout(() => {
        signalChild("SIGTERM");
        signalForceKillTimer = setTimeout(() => {
          hardKillBackstopStarted = true;
          signalChild("SIGKILL");
        }, forceKillGraceMs);
        signalForceKillTimer.unref?.();
      }, signalExitGraceMs);
      signalExitTimer.unref?.();
    },
    wasSignaled: () => firstForwardedSignal !== null,
    resolveCloseOutcome(code, signal, failed, platform = process.platform) {
      const signalCode = signal && os.constants.signals[signal];
      const forwardedCode =
        !hardKillBackstopStarted && signal === firstForwardedSignal
          ? signal === "SIGINT"
            ? 130
            : signal === "SIGTERM"
              ? 143
              : undefined
          : undefined;
      const exitCode = failed
        ? 1
        : signal
          ? platform === "win32"
            ? (forwardedCode ?? 1)
            : signalCode
              ? 128 + signalCode
              : 1
          : (code ?? 1);
      return { exitCode, reSignal: !failed && Boolean(signal) && platform !== "win32" };
    },
  };
}
