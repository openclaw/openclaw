import type { Command } from "commander";
import { providerSummaryText } from "./output.js";
import { registerLocalProvidersCommand } from "./providers-command.js";

export function registerMusicCapabilityCommands(capability: Command): void {
  const musicCommand = capability.command("music").description("Music generation");
  registerLocalProvidersCommand(
    musicCommand,
    "List music generation providers",
    async (cfg, agentId) => {
      const { listGenerationProviders } = await import("./media-providers.js");
      return listGenerationProviders("music", cfg, agentId);
    },
    providerSummaryText,
  );
}
