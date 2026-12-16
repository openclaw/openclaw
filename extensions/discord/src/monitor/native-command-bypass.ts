export function shouldBypassConfiguredAcpEnsure(commandName: string): boolean {
  const command = commandName.trim().toLowerCase();
  return command === "acp" || command === "status";
}

export function shouldBypassConfiguredAcpGuildGuards(commandName: string): boolean {
  const command = commandName.trim().toLowerCase();
  return command === "new" || command === "reset";
}
