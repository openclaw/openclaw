import { takeUtf16DotEnvPaths } from "../infra/dotenv-global-paths.js";
import { isLogLevelEnabled, type LogLevel } from "../logging/levels.js";

export async function warnAboutUtf16DotEnvFiles(logLevel?: LogLevel): Promise<void> {
  const filePaths = takeUtf16DotEnvPaths();
  if (filePaths.length === 0) {
    return;
  }
  const [{ resolveConsoleSettings }, { writeConsoleDiagnosticWarning }] = await Promise.all([
    import("../logging/console.js"),
    import("../logging/json-console-line.js"),
  ]);
  if (!isLogLevelEnabled("warn", logLevel ?? resolveConsoleSettings().level)) {
    return;
  }
  for (const filePath of filePaths) {
    writeConsoleDiagnosticWarning(
      `${filePath} seems to contain UTF-16 text, which OpenClaw cannot read. Windows PowerShell 5.1 writes it with > and >>. Copy the entries to a new UTF-8 file, and type garbled ones again.`,
    );
  }
}
