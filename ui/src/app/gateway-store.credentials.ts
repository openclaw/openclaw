import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type {
  GatewayBrowserClient,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "../api/gateway.ts";
import { loadCurrentDeviceAuthToken } from "../lib/nodes/index.ts";
import { retireBootComposer } from "./boot-composer.ts";
import {
  bootRecordOwner,
  clearBootRecords,
  readBootRecord,
  resolveBootRecordAuth,
  sameBootRecordOwner,
  selectBootRecordSignIn,
  type BootRecordOwner,
  type PendingBoot,
} from "./boot-record.ts";
import type { ApplicationGatewayConnection } from "./gateway.ts";
import { retirePluginRecoveryStorage } from "./plugin-recovery-storage.ts";
import { isRemoteControlUiIngress } from "./remote-ingress.ts";
import { clearWarmBootState } from "./warm-boot-retirement.ts";

type GatewayCredentials = Pick<
  GatewayBrowserClientOptions,
  "offlineRecoveryScope" | "url" | "token" | "bootstrapToken" | "bootstrapProfile" | "password"
> &
  Pick<GatewayBrowserClientOptions, "offlineRecoveryAuth" | "confirmDeviceOnBoot">;

export function readCredentialBootRecord(
  pending: PendingBoot,
  connection: Pick<
    ApplicationGatewayConnection,
    "gatewayUrl" | "token" | "bootstrapToken" | "password"
  >,
) {
  const readPendingRecord = (scope: string, credential: Parameters<typeof readBootRecord>[1]) =>
    readBootRecord(scope, credential, pending);
  return !connection.bootstrapToken && !connection.password
    ? readPendingRecord(gatewayCredentialScope(connection.gatewayUrl), (method) =>
        method === "token"
          ? connection.token
          : connection.token.trim()
            ? null
            : method === "device-token"
              ? loadCurrentDeviceAuthToken(connection.gatewayUrl)
              : "",
      )
    : null;
}

export function createGatewayCredentials(ownsWarmBoot: boolean, pending: PendingBoot = {}) {
  const canOwnWarmBoot = ownsWarmBoot && !isRemoteControlUiIngress();
  let scope: string | undefined;
  let capturedOwner: BootRecordOwner | undefined;
  let liveOwner: BootRecordOwner | undefined;
  let automaticBootstrap: true | undefined;
  let hasReceivedHello = false;
  let hadBootOwner = Boolean(pending.record);
  return {
    pending: () => (scope && pending.record ? readBootRecord(scope, () => "", pending) : null),
    get hasWarmBoot() {
      return capturedOwner !== undefined;
    },
    get beforeFirstHello() {
      return canOwnWarmBoot && !hasReceivedHello;
    },
    get hasStartupOwner() {
      return hadBootOwner || Boolean(pending.record);
    },
    prepare(
      connection: ApplicationGatewayConnection,
      credentialsChanged: boolean,
      previousClient: Pick<GatewayBrowserClient, "offlineRecoveryScope"> | null,
    ): GatewayCredentials {
      scope = gatewayCredentialScope(connection.gatewayUrl);
      const boot =
        canOwnWarmBoot && !credentialsChanged
          ? readCredentialBootRecord(pending, connection)
          : null;
      hadBootOwner ||= Boolean(boot || pending.record);
      if (boot) {
        capturedOwner = bootRecordOwner(boot);
        selectBootRecordSignIn(boot.authMethod);
      } else if (pending.record) {
        capturedOwner = undefined;
      }
      const credential = boot && !boot.proxy ? boot.credential : "";
      return {
        confirmDeviceOnBoot: connection.bootstrapToken
          ? (automaticBootstrap ?? (connection.bootstrapProfile === "owner" ? true : undefined))
          : boot?.proxy,
        offlineRecoveryAuth: boot && { authMethod: boot.authMethod, credential },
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
      pending.record = undefined;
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
    retire(clearCaches: boolean, signIn?: "browser" | "manual"): void {
      if (clearCaches) {
        automaticBootstrap = signIn === "browser" ? true : undefined;
        if (!signIn) {
          retireBootComposer();
        }
      }
      const gatewayScope = scope;
      const owners = capturedOwner ? [capturedOwner] : [];
      if (liveOwner && !sameBootRecordOwner(capturedOwner, liveOwner)) {
        owners.push(liveOwner);
      }
      pending.record = undefined;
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
