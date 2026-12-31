import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { CONTROL_UI_OPERATOR_ROLE } from "../api/gateway-connect-plan.ts";
import {
  clearDeviceAuthToken,
  loadDeviceAuthToken,
  peekStoredDeviceIdentityId,
} from "../lib/nodes/index.ts";
import { clearBootRecords } from "./boot-record.ts";
import type { ApplicationGateway, ApplicationGatewayConnectOptions } from "./gateway.ts";
import { retirePluginRecoveryStorage } from "./plugin-recovery-storage.ts";
import { isRemoteControlUiIngress } from "./remote-ingress.ts";
import { persistSessionToken } from "./settings.ts";
import { clearSavedOutboxes } from "./warm-boot-retirement.ts";

export function createDeviceCredentialMethods(host: {
  gatewayUrl: () => string;
  connect: (overrides: ApplicationGatewayConnectOptions) => void;
  isStopped: () => boolean;
  retireOfflineAccess: () => void;
}): Required<Pick<ApplicationGateway, "hasStoredDeviceToken" | "forgetDeviceToken">> {
  const storedOperatorDeviceId = () => {
    if (isRemoteControlUiIngress()) {
      return null;
    }
    const deviceId = peekStoredDeviceIdentityId();
    if (!deviceId) {
      return null;
    }
    const entry = loadDeviceAuthToken({
      deviceId,
      gatewayUrl: host.gatewayUrl(),
      role: CONTROL_UI_OPERATOR_ROLE,
    });
    return entry ? deviceId : null;
  };
  return {
    hasStoredDeviceToken: () => storedOperatorDeviceId() !== null,
    forgetDeviceToken: () => {
      const deviceId = storedOperatorDeviceId();
      if (!deviceId) {
        return false;
      }
      const gatewayUrl = host.gatewayUrl();
      clearBootRecords(gatewayCredentialScope(gatewayUrl));
      void clearSavedOutboxes(gatewayCredentialScope(gatewayUrl));
      host.retireOfflineAccess();
      clearDeviceAuthToken({
        deviceId,
        gatewayUrl,
        role: CONTROL_UI_OPERATOR_ROLE,
      });
      persistSessionToken(gatewayUrl, "");
      retirePluginRecoveryStorage(gatewayUrl);
      if (!host.isStopped()) {
        host.connect({ token: "", bootstrapToken: "", password: "" });
      }
      return true;
    },
  };
}
