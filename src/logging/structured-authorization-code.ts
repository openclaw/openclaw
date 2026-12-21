import { isKnownTransportErrorCode } from "../shared/assistant-error-format.js";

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
  return !(
    transportCode !== undefined &&
    normalizedPath.length > 1 &&
    normalizedPath.slice(0, -1).every((part) => part === "cause") &&
    (isKnownTransportErrorCode(transportCode) ||
      transportCode === "OPENAI_ACCESS_PROGRAM_UNAVAILABLE" ||
      transportCode === "model_request_policy_denied")
  );
}
