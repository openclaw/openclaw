import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { isTerminalInteractive } from "../cli/terminal-interactivity.js";
import { defaultRuntime as runtime } from "../runtime.js";
import { CONFIGURE_WIZARD_SECTIONS, parseConfigureWizardSections } from "./configure.shared.js";
import { runConfigureWizard } from "./configure.wizard.js";

const CONFIGURE_NON_TTY_HINT = [
  "Interactive configuration requires an interactive terminal (TTY).",
  "For non-interactive setup, use these subcommands instead:",
  `  ${formatCliCommand("openclaw config set <path> <value>")}  write a config entry`,
  `  ${formatCliCommand("openclaw config get <path>")}          read a config entry`,
  `  ${formatCliCommand("openclaw config patch")}              apply a JSON patch`,
  `  ${formatCliCommand("openclaw config validate")}           validate configuration`,
].join("\n");

export async function configureCommandFromSectionsArg(rawSections: unknown): Promise<void> {
  const { sections, invalid } = parseConfigureWizardSections(rawSections);
  if (invalid.length > 0) {
    runtime.error(
      terminalText`Invalid --section: ${invalid.map((section) => section || '""').join(", ")}. Expected one of: ${CONFIGURE_WIZARD_SECTIONS.join(", ")}. Run ${formatCliCommand("openclaw configure")} without --section to use the full wizard.`,
    );
    runtime.exit(1);
    return;
  }

  if (!isTerminalInteractive()) {
    runtime.error(CONFIGURE_NON_TTY_HINT);
    runtime.exit(1);
    return;
  }

  await runConfigureWizard(sections.length > 0 ? { sections } : {});
}
