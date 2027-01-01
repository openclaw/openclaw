import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";

const gatewayPrefix = (gatewayUrl: string, kind = "pluginRecovery") =>
  `openclaw.control.${kind}.v1:${JSON.stringify(gatewayCredentialScope(gatewayUrl))}:`;
export const pluginRecoveryAccountPrefix = (gatewayUrl: string, scope: string) =>
  `${gatewayPrefix(gatewayUrl)}${JSON.stringify(scope)}:`;
export const savedOutboxPrefix = (gatewayUrl: string, scope?: string) =>
  gatewayPrefix(gatewayUrl, "chatOutbox") + (scope ? `${JSON.stringify(scope)}:` : "");

function removeStoredKeys(
  area: "localStorage" | "sessionStorage",
  prefix: string,
  retained?: string,
): void {
  try {
    const storage = globalThis[area];
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(prefix) && (!retained || !key.startsWith(retained))) {
        storage.removeItem(key);
      }
    }
  } catch {}
}

export function clearSavedOutboxes(gatewayUrl: string, scope?: string): void {
  removeStoredKeys("localStorage", savedOutboxPrefix(gatewayUrl, scope));
}

export function retirePluginRecoveryStorage(gatewayUrl: string, retainedScope?: string): void {
  removeStoredKeys(
    "sessionStorage",
    gatewayPrefix(gatewayUrl),
    retainedScope && pluginRecoveryAccountPrefix(gatewayUrl, retainedScope),
  );
}
