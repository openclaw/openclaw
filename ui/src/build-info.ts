import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeControlUiBuildInfo } from "./build-info-normalizers.ts";
import type { ControlUiBuildInfo } from "./build-info-types.ts";

export type { ControlUiBuildInfo } from "./build-info-types.ts";

declare global {
  var OPENCLAW_CONTROL_UI_BUILD_INFO: ControlUiBuildInfo | undefined;
}

export const CONTROL_UI_BUILD_INFO =
  globalThis.OPENCLAW_CONTROL_UI_BUILD_INFO ?? normalizeControlUiBuildInfo(undefined);

export function controlUiWorkerActivationRetires(message: unknown): boolean {
  return (
    isRecord(message) &&
    message.type === "sw-updated" &&
    typeof message.version === "string" &&
    message.version !== CONTROL_UI_BUILD_INFO.buildId
  );
}

export function controlUiBuildDiffersFrom(identity: {
  version?: string | null;
  buildId?: string | null;
  controlUiBuildSource?: "bundled" | "configured";
}): boolean {
  if (identity.controlUiBuildSource === "configured") {
    return false;
  }
  const controlUiBuildId = CONTROL_UI_BUILD_INFO.buildId?.trim();
  const gatewayBuildId = identity.buildId?.trim();
  if (controlUiBuildId && controlUiBuildId !== "dev" && gatewayBuildId) {
    return controlUiBuildId !== gatewayBuildId;
  }
  const controlUiVersion = CONTROL_UI_BUILD_INFO.version?.trim();
  const gatewayVersion = identity.version?.trim();
  return Boolean(controlUiVersion && gatewayVersion && controlUiVersion !== gatewayVersion);
}
