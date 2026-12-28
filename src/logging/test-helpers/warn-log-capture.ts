import path from "node:path";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { resetLogger, setLoggerOverride } from "../logger.js";
import { createDiagnosticLogRecordCapture } from "./diagnostic-log-capture.js";

export function createWarnLogCapture(prefix: string) {
  const capture = createDiagnosticLogRecordCapture();
  setLoggerOverride({
    level: "warn",
    consoleLevel: "silent",
    file: path.join(resolvePreferredOpenClawTmpDir(), `${prefix}-${process.pid}-${Date.now()}.log`),
  });
  const matching = async (needle: string) => {
    await capture.flush();
    return capture.records
      .flatMap((record) => [record.message, ...Object.values(record.attributes ?? {})])
      .filter((value): value is string => typeof value === "string" && value.includes(needle));
  };
  return {
    async findText(needle: string): Promise<string | undefined> {
      return (await matching(needle))[0];
    },
    async countText(needle: string): Promise<number> {
      return (await matching(needle)).length;
    },
    cleanup() {
      capture.cleanup();
      setLoggerOverride(null);
      resetLogger();
    },
  };
}
