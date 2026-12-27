import { resolve } from "node:path";
import type { CopilotClientOptions, SpawnedStdioRuntimeConnection } from "@microsoft/copilot-sdk";

export interface ClientCreateOptions {
  readonly mode?: CopilotClientOptions["mode"];
  readonly copilotHome: string;
  readonly useLoggedInUser?: boolean;
  readonly gitHubToken?: string;
}

export function buildCopilotClientOptions(
  options: ClientCreateOptions,
  baseDirectory = normalizeCopilotHome(options.copilotHome),
  connection?: SpawnedStdioRuntimeConnection,
): CopilotClientOptions {
  const transport = process.env.COPILOT_SDK_DEFAULT_CONNECTION?.toLowerCase();
  if (transport && transport !== "stdio" && transport !== "inprocess") {
    throw new Error("[copilot] COPILOT_SDK_DEFAULT_CONNECTION must be stdio or inprocess");
  }
  return {
    mode: options.mode ?? "coding-agent",
    runtime:
      !connection && transport === "inprocess"
        ? { kind: "inprocess", baseDirectory }
        : { kind: "spawned-stdio", ...connection, baseDirectory },
    github: { token: options.gitHubToken, useLoggedInUser: options.useLoggedInUser },
  };
}

export function normalizeCopilotHome(copilotHome: string): string {
  let normalizedHome = resolve(copilotHome);
  if (process.platform === "win32") {
    normalizedHome = normalizedHome.toLowerCase();
  }
  return normalizedHome;
}
