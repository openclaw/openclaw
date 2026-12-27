import { resolveTimeoutMs } from "../config/timeout-defaults.js";
export const SESSION_ARCHIVE_REQUEST_TIMEOUT_MS = 10 * 60_000;
export const SESSION_ARCHIVE_REQUEST_OPTIONS = {
  get timeoutMs() {
    return resolveTimeoutMs("shared.session-archive.request", SESSION_ARCHIVE_REQUEST_TIMEOUT_MS);
  },
};
