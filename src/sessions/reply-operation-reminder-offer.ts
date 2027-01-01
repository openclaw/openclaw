const offeringReminders = new WeakSet<object>();

export function markReplyOperationOfferingReminders(operation: object): void {
  offeringReminders.add(operation);
}

export function isReplyOperationOfferingReminders(operation: object | undefined): boolean {
  return operation !== undefined && offeringReminders.has(operation);
}
