export type QaSourceProbe = {
  id: string;
  status: "pass" | "fail" | "unsupported";
  artifacts: string[];
  reason?: string;
  results?: unknown[];
};

export type QaSourcePerformanceReport = {
  schemaVersion: "qa-source-performance.v1";
  targetSha: string;
  harnessSha: string;
  repeat: number;
  startedAt: string;
  finishedAt: string;
  status: "pass" | "fail" | "unsupported";
  probes: QaSourceProbe[];
  errors: string[];
};

export function renderQaSourcePerformance(report: QaSourcePerformanceReport) {
  return [
    "# QA source performance",
    "",
    `Status: **${report.status}**`,
    "",
    `Target: \`${report.targetSha}\` · harness: \`${report.harnessSha}\` · repeat: ${report.repeat}`,
    "",
    "Source probes are advisory diagnostics, not acceptance baselines for the performance pack.",
    "",
    "Raw measurements retain their workload owner's schema and units. Historical measurements are not relabeled or mixed into this QA record.",
    "",
    "| Probe | Status | Raw evidence |",
    "| --- | --- | --- |",
    ...report.probes.map(
      (probe) =>
        `| ${probe.id} | ${probe.status} | ${probe.artifacts.map((artifact) => `\`${artifact}\``).join(", ") || probe.reason || "unavailable"} |`,
    ),
    "",
    ...report.errors.map((error) => `- ${error.replaceAll(/[\r\n|]/gu, " ")}`),
    "",
    "The workflow artifact contains raw samples and probe logs; the native JSON report includes the raw result records.",
    "",
  ].join("\n");
}
