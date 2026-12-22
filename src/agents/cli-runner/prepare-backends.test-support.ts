import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";

export function createArgBackendConfig(
  command: string,
  args = ["--print"],
  output: "text" | "json" = "text",
): CliBackendPlugin["config"] {
  return { command, args, output, input: "arg", sessionMode: "existing" };
}

export function createNativeArgMcpBackend(): CliBackendPlugin & { pluginId: string } {
  return {
    id: "native-cli",
    pluginId: "native-plugin",
    bundleMcp: true,
    bundleMcpMode: "claude-config-file",
    config: {
      ...createArgBackendConfig("native-cli"),
      systemPromptArg: "--system-prompt",
      systemPromptWhen: "first",
    },
  };
}
