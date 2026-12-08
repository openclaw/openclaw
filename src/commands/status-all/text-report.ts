import {
  renderTerminalSafeTable,
  type TableColumn,
} from "../../../packages/terminal-core/src/table.js";
import type { HealthSummary } from "../../gateway/health/types.js";
import { formatDeliveryQueueHealthLine, formatDeliveryQueueHistoryLine } from "../health-format.js";
import { redactStatusSecrets } from "../status-redaction.js";

type StatusReportContext = {
  lines: string[];
  heading: (text: string) => string;
  width: number;
};

export function appendStatusDeliveryHealth(
  health: HealthSummary,
  emitCheck: (label: string, status: "warn") => void,
  emitDetail: (text: string) => void,
) {
  const warning = formatDeliveryQueueHealthLine(health);
  if (warning) {
    emitCheck(redactStatusSecrets(warning), "warn");
  }
  const history = formatDeliveryQueueHistoryLine(health);
  if (history) {
    emitDetail(redactStatusSecrets(history));
  }
}

/** Keeps section spacing in one rendering owner. */
export function appendStatusReportHeading(context: StatusReportContext, title: string) {
  if (context.lines.length > 0) {
    context.lines.push("");
  }
  context.lines.push(context.heading(title));
}

export function appendStatusReportLines(
  context: StatusReportContext,
  title: string,
  body: string[],
) {
  appendStatusReportHeading(context, title);
  context.lines.push(...body);
}

export function appendStatusReportTable(
  context: StatusReportContext,
  title: string,
  columns: TableColumn[],
  rows: Array<Record<string, string>>,
  trailer?: string | null,
) {
  appendStatusReportHeading(context, title);
  context.lines.push(
    renderTerminalSafeTable({
      width: context.width,
      columns,
      rows,
      preserveLineBreaks: true,
    }).trimEnd(),
  );
  if (trailer) {
    context.lines.push(trailer);
  }
}
