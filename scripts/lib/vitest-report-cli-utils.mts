import { runVitestJsonReport } from "../test-report-utils.mts";
import { intFlag, parseFlagArgs, stringFlag } from "./arg-utils.mts";

type ReportDefaults = { config: string; limit: number; reportPath?: string };
type ReportLocation = { config: string; reportPath: string };

export function parseVitestReportArgs(argv: readonly string[], defaults: ReportDefaults) {
  return parseFlagArgs(
    argv,
    {
      config: defaults.config,
      limit: defaults.limit,
      reportPath: defaults.reportPath ?? "",
    },
    [
      stringFlag("--config", "config"),
      intFlag("--limit", "limit", { min: 1 }),
      stringFlag("--report", "reportPath"),
    ],
  );
}

export function loadVitestReportFromArgs(args: ReportLocation, prefix: string) {
  return runVitestJsonReport({
    config: args.config,
    reportPath: args.reportPath,
    prefix,
  });
}

export function formatMs(value: number, digits = 1) {
  return `${value.toFixed(digits)}ms`;
}
