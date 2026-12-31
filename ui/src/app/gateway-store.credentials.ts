import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type {
  GatewayBrowserClient,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "../api/gateway.ts";
import { loadCurrentDeviceAuthToken } from "../lib/nodes/index.ts";
import {
  bootDocumentProfile,
  bootRecordOwner,
  clearBootRecords,
  readBootRecord,
  requiresBootConfirmation,
  resolveBootRecordAuth,
  sameBootRecordOwner,
  selectBootRecordSignIn,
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
  includePending = false,
) {
  const { gatewayUrl, token, password, bootstrapToken } = connection;
  if (bootstrapToken || password) {
    return null;
  }
  let confirmOnBoot = false;
  const record = readBootRecord(gatewayCredentialScope(gatewayUrl), (method) => {
    if (method === "token") {
      return token;
    }
    if (token.trim()) {
      return null;
    }
    const grant = method === "device-token" ? loadCurrentDeviceAuthToken(gatewayUrl) : null;
    confirmOnBoot = grant?.confirmOnBoot !== false;
    return grant?.token ?? "";
  });
  if (record && (confirmOnBoot || record.confirmOnBoot || bootDocumentProfile(gatewayUrl))) {
    return includePending ? { ...record, confirmOnBoot: true } : null;
  }
  return record;
}

type RetryIdentity = Pick<GatewayHelloOk["auth"], "method" | "deviceToken" | "recoveryScope"> & {
  freshGrant?: boolean;
};

function confirmedReplacementScope(
  connection: ApplicationGatewayConnection,
  previousScope: string | undefined,
  auth: RetryIdentity | undefined,
) {
  if (
    !previousScope ||
    previousScope !== auth?.recoveryScope ||
    connection.bootstrapToken ||
    connection.password ||
    requiresBootConfirmation(auth.method, connection.gatewayUrl)
  ) {
    return undefined;
  }
  if (connection.token.trim()) {
    return auth.method === "token" ? previousScope : undefined;
  }
  if (!auth.method || !auth.deviceToken) {
    return undefined;
  }
  const grant = loadCurrentDeviceAuthToken(connection.gatewayUrl);
  return grant?.token === auth.deviceToken &&
    (grant.confirmOnBoot === false || (grant.confirmOnBoot === undefined && auth.freshGrant))
    ? previousScope
    : undefined;
}

export function createGatewayCredentials(ownsWarmBoot: boolean) {
  const canOwnWarmBoot = ownsWarmBoot && !isRemoteControlUiIngress();
  let scope: string | undefined;
  let capturedOwner: BootRecordOwner | undefined;
  let liveOwner: BootRecordOwner | undefined;
  let retryIdentity: RetryIdentity | undefined;
  let hasReceivedHello = false;
  return {
    get hasWarmBoot() {
      return capturedOwner !== undefined;
    },
    prepare(
      connection: ApplicationGatewayConnection,
      accessChanged: boolean,
      previousClient:
        | (Pick<GatewayBrowserClient, "offlineRecoveryScope"> & {
            readonly receivedFreshGrant?: boolean;
          })
        | null,
      previousHello?: GatewayHelloOk | null,
    ): GatewayCredentials {
      scope = gatewayCredentialScope(connection.gatewayUrl);
      const canRecover = canOwnWarmBoot && !accessChanged;
      const boot = canRecover ? readCredentialBootRecord(connection, true) : null;
      const previousScope = previousClient?.offlineRecoveryScope;
      const admitted = canRecover && previousScope && previousScope === liveOwner?.recoveryScope;
      let offlineRecoveryScope: string | undefined;
      if (boot) {
        capturedOwner = bootRecordOwner(boot);
        selectBootRecordSignIn(boot.authMethod);
        if (
          (!boot.confirmOnBoot || admitted) &&
          (!previousClient || previousScope === boot.recoveryScope)
        ) {
          offlineRecoveryScope = boot.recoveryScope;
        }
      } else if (admitted && connection.password && !connection.bootstrapToken) {
        offlineRecoveryScope = previousScope;
      } else if (canRecover && !requiresBootConfirmation(previousHello?.snapshot?.authMode)) {
        if (previousHello) {
          const { method, deviceToken, recoveryScope } = previousHello.auth ?? {};
          retryIdentity = {
            method,
            deviceToken,
            recoveryScope,
            freshGrant: previousClient?.receivedFreshGrant,
          };
        }
        offlineRecoveryScope = confirmedReplacementScope(connection, previousScope, retryIdentity);
      }
      if (!offlineRecoveryScope || boot) {
        retryIdentity = undefined;
      }
      return {
        offlineRecoveryScope,
        offlineRecoveryAuth: boot && {
          authMethod: boot.authMethod,
          credential: boot.confirmOnBoot ? "" : boot.credential,
        },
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
      retryIdentity = undefined;
      selectBootRecordSignIn(auth?.method);
      liveOwner = auth?.recoveryScope
        ? { recoveryScope: auth.recoveryScope }
        : (resolveBootRecordAuth(auth, token) ?? undefined);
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
      capturedOwner = undefined;
      liveOwner = undefined;
      retryIdentity = undefined;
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
