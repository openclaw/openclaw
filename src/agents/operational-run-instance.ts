import { randomUUID } from "node:crypto";

export type OperationalRunInstanceRef = Readonly<{
  instanceId: string;
  runId: string;
}>;

export function createOperationalRunInstanceRef(runId: string): OperationalRunInstanceRef {
  return Object.freeze({ instanceId: randomUUID(), runId });
}
