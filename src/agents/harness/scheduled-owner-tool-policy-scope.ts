import { AsyncContext } from "../../shared/async-context.js";

const scheduledOwnerToolPolicyRestricted = new AsyncContext<boolean>(
  Symbol("scheduledOwnerToolPolicyRestricted"),
);

export function runWithScheduledOwnerToolPolicyRestricted<T>(restricted: boolean, run: () => T): T {
  return scheduledOwnerToolPolicyRestricted.run(restricted, run);
}

export function isScheduledOwnerToolPolicyRestricted(): boolean {
  return scheduledOwnerToolPolicyRestricted.getStore() === true;
}
