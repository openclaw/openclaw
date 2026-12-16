import { theme } from "../../../packages/terminal-core/src/theme.js";
import { defaultRuntime } from "../../runtime.js";

export function printUpdatePreviewText(
  preview: {
    root: string;
    installKind: string;
    mode: string;
    effectiveChannel: string;
    tag: string;
    currentVersion: string | null;
    targetVersion: string | null;
    targetVersionReason?: string;
    downgradeRisk: boolean | null;
    actions: string[];
    notes: string[];
  },
  { showUnknownCurrentVersion = false }: { showUnknownCurrentVersion?: boolean } = {},
) {
  defaultRuntime.log(theme.heading("Update dry-run"));
  defaultRuntime.log(theme.muted("No changes were applied."));
  defaultRuntime.log("");
  defaultRuntime.log(`  Root: ${theme.muted(preview.root)}`);
  defaultRuntime.log(`  Install kind: ${theme.muted(preview.installKind)}`);
  defaultRuntime.log(`  Mode: ${theme.muted(preview.mode)}`);
  defaultRuntime.log(`  Channel: ${theme.muted(preview.effectiveChannel)}`);
  defaultRuntime.log(`  Tag/spec: ${theme.muted(preview.tag)}`);
  if (showUnknownCurrentVersion && !preview.currentVersion) {
    defaultRuntime.log("  Current version: unknown");
  } else if (preview.currentVersion) {
    defaultRuntime.log(`  Current version: ${theme.muted(preview.currentVersion)}`);
  }
  if (preview.targetVersion) {
    defaultRuntime.log(`  Target version: ${theme.muted(preview.targetVersion)}`);
  } else if (preview.targetVersionReason) {
    defaultRuntime.log(`  Target version: unresolved (${preview.targetVersionReason})`);
  }
  if (preview.downgradeRisk === null) {
    defaultRuntime.log(
      theme.warn(
        "  Downgrade risk is unknown. Confirmation is required if the versions cannot be compared.",
      ),
    );
  } else if (preview.downgradeRisk) {
    defaultRuntime.log(theme.warn("  Downgrade confirmation would be required in a real run."));
  }

  const printSection = (heading: string, lines: string[], format = (line: string) => line) => {
    if (lines.length === 0) {
      return;
    }
    defaultRuntime.log("");
    defaultRuntime.log(theme.heading(heading));
    for (const line of lines) {
      defaultRuntime.log(`  - ${format(line)}`);
    }
  };
  printSection("Planned actions:", preview.actions);
  printSection("Notes:", preview.notes, theme.muted);
}
