export function filterPersonalReminderOwnerDeny(deny: string[], admitted: boolean): string[] {
  return admitted ? deny.filter((name) => name !== "automations") : deny;
}
