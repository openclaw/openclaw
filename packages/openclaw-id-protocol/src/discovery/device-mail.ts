import { isClawId } from "../keys.js";
import type { SignedStatement } from "../statements/types.js";

export type DeviceMailOperation = "bind" | "receive" | "send" | "ack";

export const DEVICE_MAIL_WAIT_SECONDS = 20;
export const DEVICE_MAIL_RELAY_TIMEOUT_MS = DEVICE_MAIL_WAIT_SECONDS * 1000 + 15_000;
export const DEVICE_MAIL_REQUEST_TIMEOUT_MS = DEVICE_MAIL_RELAY_TIMEOUT_MS + 10_000;

export type DeviceMailRequest = {
  operation: DeviceMailOperation;
  body: string;
  after: string;
  signature: string;
  idToken: string;
  certificate: SignedStatement<"OwnerDeviceCert">;
};

export function deviceMailRoute(operation: DeviceMailOperation, clawId: string, after: string) {
  if (!isClawId(clawId)) {
    throw new Error("invalid claw id");
  }
  if (!/^(0|[1-9][0-9]{0,14})$/.test(after)) {
    throw new Error("invalid mailbox cursor");
  }
  const mail = `/v1/claws/${clawId}/mailbox`;
  switch (operation) {
    case "bind":
      return { method: "POST", path: "/v1/devices" };
    case "receive":
      return {
        method: "GET",
        path: `${mail}/device?after=${after}&wait=${DEVICE_MAIL_WAIT_SECONDS}`,
      };
    case "send":
      return { method: "POST", path: mail };
    case "ack":
      return { method: "POST", path: `${mail}/device/ack` };
    default:
      throw new Error("invalid mailbox operation");
  }
}
