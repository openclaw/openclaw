import type { DaemonStatus } from "./status.gather.js";

export function createStatusWithSecretListener(): DaemonStatus {
  const password = "fixture-head fixture-tail";
  return {
    service: {
      label: "LaunchAgent",
      loaded: true,
      loadState: { status: "loaded" },
      loadedText: "loaded",
      notLoadedText: "not loaded",
    },
    extraServices: [],
    port: {
      port: 18789,
      status: "busy",
      listeners: [
        {
          pid: 4242,
          commandLine: `server --password ${process.platform === "win32" ? `"${password}"` : password}`,
        },
      ],
      hints: [],
    },
  };
}
