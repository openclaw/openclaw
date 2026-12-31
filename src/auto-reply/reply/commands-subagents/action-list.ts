import {
  buildSubagentList,
  readSubagentListSessionEntries,
} from "../../../agents/subagents/registry/subagent-list.js";
import { commandReply } from "../command-gates.js";
import { formatExecutionObservation } from "../commands-status-subagents.js";
import type { CommandHandlerResult } from "../commands-types.js";
import { type SubagentsCommandContext, RECENT_WINDOW_MINUTES } from "./shared.js";

export async function handleSubagentsListAction(
  ctx: SubagentsCommandContext,
): Promise<CommandHandlerResult> {
  const { params, readContext } = ctx;
  const list = buildSubagentList({
    context: readContext.list,
    sessionEntries: await readSubagentListSessionEntries(params.cfg, readContext.list),
    taskMaxChars: 110,
  });
  const formatRow = (entry: (typeof list.active)[number]) => {
    if (entry.endedAt !== undefined) {
      return entry.line;
    }
    const activity = formatExecutionObservation(entry.execution);
    return activity === entry.status ? entry.line : `${entry.line} · activity: ${activity}`;
  };
  const formatRows = (rows: typeof list.active) =>
    rows.length ? rows.map(formatRow).join("\n") : "(none)";
  return commandReply(
    [
      "active subagents:",
      "-----",
      formatRows(list.active),
      "",
      `recent subagents (last ${RECENT_WINDOW_MINUTES}m):`,
      "-----",
      formatRows(list.recent),
    ].join("\n"),
  );
}
