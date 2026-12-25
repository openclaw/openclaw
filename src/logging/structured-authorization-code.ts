import { isKnownTransportErrorCode } from "../shared/assistant-error-format.js";
import { API_KEY_EXPIRED_ERROR_CODE } from "../shared/provider-run-failure-shape.js";

export function shouldRedactStructuredAuthorizationCode(
  normalizedKey: string,
  path: readonly string[],
  value?: string,
  objectPath = true,
): boolean {
  if (normalizedKey !== "code") {
    return false;
  }
  const transportCode = objectPath ? value : undefined;
  const normalizedPath = path.map((part) => part.toLowerCase());
  if (normalizedPath.at(-2) === "arguments" && value !== undefined && /\s/u.test(value)) {
    return false;
  }
  if (
    normalizedPath.length === 1 ||
    (normalizedPath.at(-1) === "code" &&
      ["error", "nodeerror", "status", "details", "warnings"].includes(normalizedPath.at(-2) ?? ""))
  ) {
    return false;
  }
  const providerKeyCode =
    transportCode === "invalid_api_key" || transportCode === API_KEY_EXPIRED_ERROR_CODE;
  if (providerKeyCode && normalizedPath.length === 2 && normalizedPath[0] === "errorbody") {
    return false;
  }
  return !(
    transportCode !== undefined &&
    normalizedPath.length > 1 &&
    normalizedPath.slice(0, -1).every((part) => part === "cause") &&
    (providerKeyCode ||
      isKnownTransportErrorCode(transportCode) ||
      transportCode === "OPENAI_ACCESS_PROGRAM_UNAVAILABLE")
  );
}
