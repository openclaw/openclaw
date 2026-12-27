import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

export function registerCodexCliMetadata(api: OpenClawPluginApi): void {
  api.registerCli(
    async ({ program, config }) => {
      const { registerCodexSessionCli } = await import("./src/session-cli.js");
      registerCodexSessionCli(program, config);
    },
    {
      descriptors: [
        {
          name: "codex",
          description: "Inspect and branch from Codex sessions through the Gateway",
          hasSubcommands: true,
        },
      ],
    },
  );
}

export default definePluginEntry({
  id: "codex",
  name: "Codex",
  description: "Codex app-server harness and native session supervision.",
  register: registerCodexCliMetadata,
});
