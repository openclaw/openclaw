import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  configFailureHeading,
  formatInvalidConfigDetails,
  isConfigReadFailure,
} from "../config/io.invalid-config.js";
import { normalizeConfigIssues } from "../config/issue-format.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { formatInvalidConfigRepairHint } from "./config-recovery-hints.js";
import { formatCliJsonFailure } from "./failure-output.js";

export function formatConfigReadFailureForCli(
  snapshot: Pick<ConfigFileSnapshot, "path" | "issues" | "readError">,
): string | undefined {
  if (!isConfigReadFailure(snapshot)) {
    return undefined;
  }
  return [
    `${configFailureHeading(snapshot)}: ${sanitizeTerminalText(shortenHomePath(snapshot.path))}`,
    formatInvalidConfigDetails(snapshot.issues),
    "Resolve the read error shown above, then retry.",
  ].join("\n");
}

export function writeInvalidConfigCliJson(
  runtime: RuntimeEnv,
  snapshot: Pick<
    ConfigFileSnapshot,
    "path" | "valid" | "issues" | "warnings" | "legacyIssues" | "readError"
  >,
): void {
  writeRuntimeJson(runtime, {
    ...formatCliJsonFailure(`${configFailureHeading(snapshot)}: ${shortenHomePath(snapshot.path)}`),
    repairHint: formatInvalidConfigRepairHint(snapshot, "to repair, then retry."),
    issues: normalizeConfigIssues(snapshot.issues),
  });
}
