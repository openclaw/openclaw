export function reportLauncherUsageError(exitCode: number): void {
  if (exitCode !== 0 && process.env.OPENCLAW_LAUNCHER_IPC === "1" && process.connected) {
    process.send?.({ type: "openclaw.usage-error", exitCode }, () => {});
  }
}
