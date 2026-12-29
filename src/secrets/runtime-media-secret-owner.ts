import type {
  MediaUnderstandingCapability,
  MediaUnderstandingModelConfig,
} from "../config/types.tools.js";
import { tokenizeConcreteConfigPath } from "../shared/dot-path.js";
import {
  findActiveDegradedSecretOwner,
  SecretSurfaceUnavailableError,
} from "./runtime-degraded-state.js";

export function runtimeMediaModelSecretOwnerId(index: number): string {
  return `media-model:shared:${index}`;
}

export function runtimeMediaRequestSecretOwnerId(capability: MediaUnderstandingCapability): string {
  return `media-model:${capability}:request`;
}

function modelRequestOverridesPath(entry: MediaUnderstandingModelConfig, path: string): boolean {
  const request = entry.request;
  if (!request) {
    return false;
  }
  const segments = tokenizeConcreteConfigPath(path).tokens;
  const field = segments[4];
  if (field === "auth" || field === "tls" || field === "proxy") {
    return request[field] !== undefined;
  }
  const headerKey = segments[5];
  const headerName =
    field === "headers" && typeof headerKey === "string" ? headerKey.toLowerCase() : undefined;
  const authHeader =
    request.auth?.mode === "authorization-bearer"
      ? "authorization"
      : request.auth?.mode === "header"
        ? request.auth.headerName.trim().toLowerCase()
        : undefined;
  return Boolean(
    headerName &&
    (authHeader === headerName ||
      Object.keys(request.headers ?? {}).some((key) => key.toLowerCase() === headerName)),
  );
}

export function assertRuntimeMediaRequestSecretOwnerAvailable(params: {
  capability: MediaUnderstandingCapability;
  entry: MediaUnderstandingModelConfig;
}): void {
  const owner = findActiveDegradedSecretOwner(
    "capability",
    runtimeMediaRequestSecretOwnerId(params.capability),
  );
  if (owner && owner.paths.some((path) => !modelRequestOverridesPath(params.entry, path))) {
    throw new SecretSurfaceUnavailableError(owner);
  }
}
