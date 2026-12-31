import {
  type DeviceAuthEntry,
  normalizeDeviceAuthRole,
  normalizeDeviceAuthScopes,
} from "../shared/device-auth.js";
import type { ClientTokenRecord } from "./client-credential-schema.js";

export type DeviceAuthTokenObservation = {
  entry: DeviceAuthEntry | null;
  expectedToken: string | null;
};
type DeviceAuthRow = Pick<ClientTokenRecord, "token" | "role" | "scopes_json" | "updated_at_ms">;

export function decodeClientNativeTokenRole(stored: string): {
  role: string;
  gateway: string | null;
} {
  const parts = stored.split(".");
  if (parts.length === 3 && parts[0] === "v2" && parts[1] !== undefined && parts[2] !== undefined) {
    try {
      const decode = (component: string) => {
        if (!/^[A-Za-z0-9_-]*$/u.test(component) || component.length % 4 === 1) {
          throw new Error("Invalid component");
        }
        return new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.from(component, "base64url"),
        );
      };
      return { gateway: decode(parts[1]), role: decode(parts[2]) };
    } catch {}
  }
  return { role: stored, gateway: null };
}

export function deviceAuthEntryFromRow(row: DeviceAuthRow): DeviceAuthEntry | null {
  try {
    const scopes = JSON.parse(row.scopes_json) as unknown;
    if (!Array.isArray(scopes)) {
      return null;
    }
    return {
      token: row.token,
      role: row.role,
      scopes: normalizeDeviceAuthScopes(scopes),
      updatedAtMs: row.updated_at_ms,
    };
  } catch {
    return null;
  }
}

export function createDeviceAuthEntry(params: {
  role: string;
  token: string;
  scopes?: string[];
  updatedAtMs?: number;
}): DeviceAuthEntry {
  return {
    token: params.token,
    role: normalizeDeviceAuthRole(params.role),
    scopes: normalizeDeviceAuthScopes(params.scopes),
    updatedAtMs: params.updatedAtMs ?? Date.now(),
  };
}
