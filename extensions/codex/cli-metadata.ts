import { getRootOptionAwareCommandPath } from "openclaw/plugin-sdk/cli-argv";
import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

export function registerCodexCliMetadata(api: OpenClawPluginApi): void {
  api.registerCli(
    async ({ program }) => {
      const { registerCodexSessionCli } = await import("./src/session-cli.js");
      registerCodexSessionCli(program);
    },
    {
      descriptors: [
        {
          name: "codex",
          description: "Inspect and branch from Codex sessions through the Gateway",
          hasSubcommands: true,
          machineOutput: ({ argv }) => getRootOptionAwareCommandPath(argv, 2)[1] === "plugin-plan",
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
