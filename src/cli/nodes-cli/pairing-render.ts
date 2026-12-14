import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { renderTable } from "../../../packages/terminal-core/src/table.js";
import { formatTimeAgo } from "../../infra/format-time/format-relative.ts";
import { resolveNodePairApprovalScopes } from "../../infra/node-pairing-authz.js";
import type { PairedNode, PendingRequest } from "../../shared/node-list-types.js";

/** Render pending pairing requests and command details with sanitized node values. */
export function renderPendingPairingRequestsTable(params: {
  pending: PendingRequest[];
  paired: PairedNode[];
  now: number;
  tableWidth: number;
  theme: {
    heading: (text: string) => string;
    muted: (text: string) => string;
  };
}) {
  const { pending, paired, now, tableWidth, theme } = params;
  const approvedByNode = new Map(paired.map((node) => [node.nodeId, node.commands]));
  const commandDetails = pending.flatMap((request) => {
    const commands = filterStringEntries(request.commands);
    if (commands.length === 0) {
      return [];
    }
    const approvedCommands = approvedByNode.get(request.nodeId);
    const approved = Array.isArray(approvedCommands)
      ? new Set(filterStringEntries(approvedCommands))
      : undefined;
    const commandList = commands
      .map((command) => `${command}${approved && !approved.has(command) ? " (new)" : ""}`)
      .join(", ");
    return [terminalText`${request.requestId}: commands ${commandList}`];
  });
  const rows = pending.map((r) => ({
    Request: terminalText`${r.requestId}`,
    Node: terminalText`${r.displayName?.trim() || r.nodeId}`,
    IP: terminalText`${r.remoteIp ?? ""}`,
    Scopes: terminalText`${resolveNodePairApprovalScopes(r.commands, r.requiredApproveScopes).join(", ")}`,
    Requested:
      typeof r.ts === "number" ? formatTimeAgo(Math.max(0, now - r.ts)) : theme.muted("unknown"),
  }));
  const table = renderTable({
    width: tableWidth,
    columns: [
      { key: "Request", header: "Request", minWidth: 8 },
      { key: "Node", header: "Node", minWidth: 14, flex: true },
      { key: "IP", header: "IP", minWidth: 10 },
      { key: "Requested", header: "Requested", minWidth: 12 },
      { key: "Scopes", header: "Approval scopes", minWidth: 14, flex: true },
    ],
    rows,
  }).trimEnd();
  return {
    heading: theme.heading("Pending"),
    table: [table, ...commandDetails].join("\n"),
  };
}
