import { takeUtf16DotEnvPaths } from "../infra/dotenv-global-paths.js";
import { loggingState, withoutFileLogging } from "../logging/state.js";

export async function warnAboutUtf16DotEnvFiles(): Promise<void> {
  const filePaths = takeUtf16DotEnvPaths();
  if (filePaths.length === 0) {
    return;
  }
  const { createSubsystemLogger } = await import("../logging/subsystem.js");
  const logger = createSubsystemLogger("infra:dotenv");
  const { cachedSettings, cachedConsoleSettings } = loggingState;
  loggingState.cachedConsoleSettings = null;
  withoutFileLogging(() => {
    for (const filePath of filePaths) {
      logger.warn(
        `${filePath} seems to contain UTF-16 text, which OpenClaw cannot read. Windows PowerShell 5.1 writes it with > and >>. Copy the entries to a new UTF-8 file, and type garbled ones again.`,
      );
    }
  });
  Object.assign(loggingState, { cachedSettings, cachedConsoleSettings });
}
