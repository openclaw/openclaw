export function withoutReportNetwork<T>(run: () => T): T {
  const report: NodeJS.ProcessReport & { excludeNetwork?: boolean } = process.report;
  const { excludeNetwork } = report;
  report.excludeNetwork = true;
  try {
    return run();
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}
