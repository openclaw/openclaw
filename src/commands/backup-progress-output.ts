import { clearActiveProgressLine } from "../../packages/terminal-core/src/progress-line.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { RuntimeEnv } from "../runtime.js";

const backupProgressLog = createSubsystemLogger("backup");

/** Keep machine-readable stdout clean without classifying routine progress as an error. */
export function createBackupProgressOutput(runtime: RuntimeEnv, json: boolean | undefined) {
  if (!json) {
    return (message: string) => runtime.log(message);
  }
  return (message: string) => {
    backupProgressLog.info(message, { consoleMessage: false });
    clearActiveProgressLine();
    process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
  };
}
