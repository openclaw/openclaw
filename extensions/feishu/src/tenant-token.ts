import * as Lark from "@larksuiteoapi/node-sdk";
import { captureChannelReadAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { captureFeishuSendAuthority } from "./send-context.js";

export const INVALID_TENANT_TOKEN = 99991663;

export function captureTenantReplayAuthority() {
  const assertRead = captureChannelReadAuthority();
  const assertSend = captureFeishuSendAuthority();
  return () => {
    assertRead?.();
    assertSend?.();
  };
}

type TenantGrant = { token: string };
type GetTenantToken = (rejected?: TenantGrant) => Promise<TenantGrant>;
const managedClients = new WeakMap<Lark.Client, { owner: object; getToken: GetTenantToken }>();

export function getFeishuCredentialOwner(client: Lark.Client): object {
  return managedClients.get(client)?.owner ?? client;
}

export function createSdkTokenCache(appId: string) {
  const owner = {};
  const delegate = new Lark.DefaultCache();
  const namespace = { namespace: appId };
  let current: TenantGrant | undefined;
  let refresh: Promise<TenantGrant> | undefined;
  const cache: Lark.Cache = {
    get: (key, opts) => delegate.get(key, opts),
    set(key, value, expiry, opts) {
      if (
        key === Lark.CTenantAccessToken &&
        opts?.namespace === appId &&
        current?.token !== value
      ) {
        current = typeof value === "string" ? { token: value } : undefined;
      }
      return delegate.set(key, value, expiry, opts);
    },
  };
  return {
    cache,
    bind(client: Lark.Client) {
      const acquire = async (): Promise<TenantGrant> => {
        const token: unknown = await client.tokenManager.getTenantAccessToken();
        if (typeof token !== "string" || !token) {
          throw new Error("Feishu tenant token unavailable");
        }
        return current?.token === token ? current : { token };
      };
      const getToken: GetTenantToken = (rejected) => {
        if (refresh) {
          return refresh;
        }
        if (rejected === undefined || rejected !== current) {
          return acquire();
        }
        current = undefined;
        refresh = delegate
          .set(Lark.CTenantAccessToken, "", 1, namespace)
          .then(acquire)
          .finally(() => {
            refresh = undefined;
          });
        return refresh;
      };
      managedClients.set(client, { owner, getToken });
    },
  };
}

type SdkOptions = ReturnType<typeof Lark.withUserAccessToken>;

export function createManagedMessageAttempt<T>(
  client: Lark.Client,
  send: (...opts: [] | [SdkOptions]) => Promise<T>,
) {
  const getToken = managedClients.get(client)?.getToken;
  if (!getToken) {
    return () => send();
  }
  let retried = false;
  const assertReplay = captureTenantReplayAuthority();
  return async () => {
    const token = await getToken();
    try {
      const response = await send(Lark.withUserAccessToken(token.token));
      if (retried || !isRecord(response) || response.code !== INVALID_TENANT_TOKEN) {
        return response;
      }
    } catch (error) {
      if (
        retried ||
        !isRecord(error) ||
        !isRecord(error.response) ||
        (error.response.status !== 400 && error.response.status !== 401) ||
        !isRecord(error.response.data) ||
        error.response.data.code !== INVALID_TENANT_TOKEN
      ) {
        throw error;
      }
    }
    retried = true;
    assertReplay();
    const next = await getToken(token);
    assertReplay();
    return send(Lark.withUserAccessToken(next.token));
  };
}
