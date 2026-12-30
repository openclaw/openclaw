import { randomUUID } from "node:crypto";

const gatewayProcessInstanceId = randomUUID();

export function getGatewayProcessInstanceId(): string {
  return gatewayProcessInstanceId;
}
