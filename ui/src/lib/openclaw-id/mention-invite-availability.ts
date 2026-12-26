import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { isGatewayMethodAdvertised } from "../gateway-methods.ts";

export function canInviteNewFromMentions(context: ApplicationContext): boolean {
  const snapshot = context.gateway.snapshot;
  return (
    context.config.current.openclawIdEnabled === true &&
    readGatewayOperatorAccess(snapshot).canAdmin &&
    (isGatewayMethodAdvertised(snapshot, "openclawId.membership") === true ||
      isGatewayMethodAdvertised(snapshot, "openclawId.authority") === true) &&
    isGatewayMethodAdvertised(snapshot, "session.members.setAccess") === true
  );
}
