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
  type BootRecordOwner,
} from "./boot-record.ts";
import type { ApplicationGatewayConnection } from "./gateway.ts";
import { clearSavedOutboxes, retirePluginRecoveryStorage } from "./plugin-recovery-storage.ts";
import { isRemoteControlUiIngress } from "./remote-ingress.ts";
import { clearWarmBootState } from "./warm-boot-retirement.ts";

type GatewayCredentials = Pick<
  GatewayBrowserClientOptions,
  "offlineRecoveryScope" | "url" | "token" | "bootstrapToken" | "bootstrapProfile" | "password"
> &
  Pick<GatewayBrowserClientOptions, "offlineRecoveryAuth">;

export function canRequestBrowserBootstrap(
  connection: ApplicationGatewayConnection,
  basePath: string,
) {
  const location = globalThis.location;
  if (
    location?.protocol !== "https:" ||
    gatewayCredentialScope(connection.gatewayUrl) !==
      gatewayCredentialScope(`wss://${location.host}${basePath}`) ||
    connection.token ||
    connection.password ||
    connection.bootstrapToken
  ) {
    return false;
  }
  const gatewayUrl = new URL(connection.gatewayUrl);
  return !gatewayUrl.username && !gatewayUrl.password && !gatewayUrl.hash;
}

export function readCredentialBootRecord(
  connection: Pick<
    ApplicationGatewayConnection,
    "gatewayUrl" | "token" | "bootstrapToken" | "password"
  >,
) {
  return !connection.bootstrapToken && !connection.password
    ? readBootRecord(gatewayCredentialScope(connection.gatewayUrl), (method) =>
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

export function createGatewayCredentials(ownsWarmBoot: boolean) {
  const canOwnWarmBoot = ownsWarmBoot && !isRemoteControlUiIngress();
  let scope: string | undefined;
  let capturedOwner: BootRecordOwner | undefined;
  let liveOwner: BootRecordOwner | undefined;
  let outboxOwner: string | undefined;
  let hasReceivedHello = false;
  return {
    get hasWarmBoot() {
      return capturedOwner !== undefined;
    },
    prepare(
      connection: ApplicationGatewayConnection,
      credentialsChanged: boolean,
      previousClient: Pick<GatewayBrowserClient, "offlineRecoveryScope"> | null,
    ): GatewayCredentials {
      const gatewayScope = gatewayCredentialScope(connection.gatewayUrl);
      if (scope !== gatewayScope) {
        outboxOwner = undefined;
      }
      scope = gatewayScope;
      const boot =
        canOwnWarmBoot && !credentialsChanged ? readCredentialBootRecord(connection) : null;
      if (boot) {
        capturedOwner = bootRecordOwner(boot);
        outboxOwner ??= boot.recoveryScope;
        selectBootRecordSignIn(boot.authMethod);
      }
      return {
        offlineRecoveryAuth: boot && { authMethod: boot.authMethod, credential: boot.credential },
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
      if (scope && recoveryScope && outboxOwner && outboxOwner !== recoveryScope) {
        clearSavedOutboxes(scope, outboxOwner);
      }
      outboxOwner = recoveryScope;
    },
    releaseOutbox(): void {
      outboxOwner = undefined;
    },
    retire(clearCaches: boolean): void {
      const gatewayScope = scope;
      const owners = capturedOwner ? [capturedOwner] : [];
      if (liveOwner && !sameBootRecordOwner(capturedOwner, liveOwner)) {
        owners.push(liveOwner);
      }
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
