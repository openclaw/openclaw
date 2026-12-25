import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { formatPortCommandLine } from "../../infra/ports-format.js";
import type { PortConnection, PortListener } from "../../infra/ports-types.js";
import type { DaemonStatus } from "./status.gather.js";

function maskCommandLines<T extends PortListener>(entries: T[]): T[] {
  return entries.map((entry) =>
    entry.commandLine ? { ...entry, commandLine: formatPortCommandLine(entry) } : entry,
  );
}

export function maskStatusCommandLines<
  T extends Pick<DaemonStatus, "port" | "portCli" | "connections">,
>(status: T): T {
  const { port, portCli, connections } = status;
  return {
    ...status,
    ...(port && { port: { ...port, listeners: maskCommandLines(port.listeners) } }),
    ...(portCli && { portCli: { ...portCli, listeners: maskCommandLines(portCli.listeners) } }),
    ...(connections && {
      connections: { ...connections, established: maskCommandLines(connections.established) },
    }),
  };
}

export function formatStatusConnection(
  connection: PortConnection,
  displayPath: (path: string) => string,
): string {
  const pid = connection.pid ? `pid=${connection.pid}` : "pid=?";
  const ppid = connection.ppid ? ` ppid=${connection.ppid}` : "";
  const direction = ` ${connection.direction}`;
  const command = connection.command ? ` ${connection.command}` : "";
  const address = connection.address ? ` ${connection.address}` : "";
  const displayedCommandLine = connection.commandLine && formatPortCommandLine(connection);
  const commandLine = displayedCommandLine ? ` cmd=${displayPath(displayedCommandLine)}` : "";
  return terminalText`${pid}${ppid}${direction}${command}${address}${commandLine}`;
}
