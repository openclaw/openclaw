export function resolveExitWatchShell(platform: NodeJS.Platform = process.platform): {
  command: string;
  argsFor: (command: string) => string[];
} {
  if (platform === "win32") {
    return {
      command: process.env.ComSpec?.trim() || "cmd.exe",
      argsFor: (command: string) => ["/d", "/s", "/c", command],
    };
  }
  return { command: "bash", argsFor: (command: string) => ["-lc", command] };
}
