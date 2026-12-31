import type { refResolutionError } from "./resolve-errors.js";

export type SecretRefErrorHandler = (error: ReturnType<typeof refResolutionError>) => void;

export type SecretRefResolveCache = {
  resolvedByRefKey?: Map<string, Promise<unknown>>;
  filePayloadByProvider?: Map<string, Promise<unknown>>;
};
