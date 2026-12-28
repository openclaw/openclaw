import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type {
  GatewayBrowserClient,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "../api/gateway.ts";
import { loadCurrentDeviceAuthToken } from "../lib/nodes/index.ts";
import {
  bootRecordOwner,
  clearBootRecords,
  readBootRecord,
  resolveBootRecordAuth,
  sameBootRecordOwner,
  selectBootRecordSignIn,
  type BootRecord,
  type BootRecordOwner,
} from "./boot-record.ts";
import type { ApplicationGatewayConnection } from "./gateway.ts";
import { retirePluginRecoveryStorage } from "./plugin-recovery-storage.ts";
import { isRemoteControlUiIngress } from "./remote-ingress.ts";
import { clearWarmBootState } from "./warm-boot-retirement.ts";

type GatewayCredentials = Pick<
  GatewayBrowserClientOptions,
  "offlineRecoveryScope" | "url" | "token" | "bootstrapToken" | "bootstrapProfile" | "password"
> &
  Pick<GatewayBrowserClientOptions, "offlineRecoveryAuth">;

export function readCredentialBootRecord(
  connection: Pick<
    ApplicationGatewayConnection,
    "gatewayUrl" | "token" | "bootstrapToken" | "password"
  >,
  pendingRead?: { record?: BootRecord },
) {
  return !connection.bootstrapToken && !connection.password
    ? readBootRecord(
        gatewayCredentialScope(connection.gatewayUrl),
        (method) =>
          method === "token"
            ? connection.token
            : connection.token.trim()
              ? null
              : method === "device-token"
                ? loadCurrentDeviceAuthToken(connection.gatewayUrl)
                : "",
        undefined,
        pendingRead,
      )
    : null;
}

export function createGatewayCredentials(ownsWarmBoot: boolean) {
  const canOwnWarmBoot = ownsWarmBoot && !isRemoteControlUiIngress();
  let scope: string | undefined;
  let capturedOwner: BootRecordOwner | undefined;
  let liveOwner: BootRecordOwner | undefined;
  let hasReceivedHello = false;
  const pendingRead: { record?: BootRecord } = {};
  return {
    pending: () =>
      scope && capturedOwner ? readBootRecord(scope, () => "", capturedOwner, pendingRead) : null,
    get hasWarmBoot() {
      return capturedOwner !== undefined;
    },
    prepare(
      connection: ApplicationGatewayConnection,
      credentialsChanged: boolean,
      previousClient: Pick<GatewayBrowserClient, "offlineRecoveryScope"> | null,
    ): GatewayCredentials {
      scope = gatewayCredentialScope(connection.gatewayUrl);
      pendingRead.record = undefined;
      const boot =
        canOwnWarmBoot && !credentialsChanged
          ? readCredentialBootRecord(connection, pendingRead)
          : null;
      if (boot) {
        capturedOwner = bootRecordOwner(boot);
        selectBootRecordSignIn(boot.authMethod);
      }
      return {
        offlineRecoveryAuth: boot && {
          authMethod: boot.authMethod,
          credential: boot.proxy ? "" : boot.credential,
        },
        offlineRecoveryScope:
          canOwnWarmBoot && !credentialsChanged
            ? (previousClient?.offlineRecoveryScope ?? boot?.recoveryScope)
            : undefined,
        url: connection.gatewayUrl,
        token: connection.token.trim() ? connection.token : undefined,
        bootstrapToken: connection.bootstrapToken.trim() ? connection.bootstrapToken : undefined,
        bootstrapProfile: connection.bootstrapProfile,
        password: connection.password.trim() ? connection.password : undefined,
      };
    },
    acceptHello(auth: GatewayHelloOk["auth"], token: string): void {
      if (!canOwnWarmBoot) {
        return;
      }
      selectBootRecordSignIn(auth?.method);
      const credentials = resolveBootRecordAuth(auth, token);
      liveOwner = auth?.recoveryScope
        ? { recoveryScope: auth.recoveryScope }
        : credentials
          ? bootRecordOwner(credentials)
          : undefined;
    },
    connectionAfterHello(connection: ApplicationGatewayConnection, controlUiBuildFresh: boolean) {
      const preserveInitialConnection =
        !hasReceivedHello &&
        controlUiBuildFresh &&
        !connection.bootstrapToken &&
        connection.bootstrapProfile === undefined;
      hasReceivedHello = true;
      return preserveInitialConnection
        ? connection
        : { ...connection, bootstrapToken: "", bootstrapProfile: undefined };
    },
    acceptRecoveryScope(gatewayUrl: string, recoveryScope?: string): void {
      retirePluginRecoveryStorage(gatewayUrl, recoveryScope);
    },
    retire(clearCaches: boolean): void {
      const gatewayScope = scope;
      const owners = capturedOwner ? [capturedOwner] : [];
      if (liveOwner && !sameBootRecordOwner(capturedOwner, liveOwner)) {
        owners.push(liveOwner);
      }
      pendingRead.record = undefined;
      capturedOwner = undefined;
      liveOwner = undefined;
      if (!gatewayScope) {
        return;
      }
      retirePluginRecoveryStorage(gatewayScope);
      const clear = clearCaches ? clearWarmBootState : clearBootRecords;
      for (const owner of owners) {
        void clear(gatewayScope, owner);
      }
    },
  };
}
