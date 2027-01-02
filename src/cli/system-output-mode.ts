import { getMachineOutputCommandPath } from "./machine-output-argv.js";

export function isSystemMachineOutput(argv: readonly string[]): boolean {
  const [, command, action] = getMachineOutputCommandPath(argv, 3);
  return (
    command === "presence" ||
    (command === "heartbeat" && (action === "disable" || action === "enable" || action === "last"))
  );
}
