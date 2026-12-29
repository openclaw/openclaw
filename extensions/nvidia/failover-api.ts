export const degradedFunctionFailure = {
  provider: "nvidia",
  status: 400,
  code: "400",
  excludedErrorType: "invalid_request_error",
  messageBody: /^400(?::\s*|\s+)(\{[\s\S]*\})(?:; Retry-After: \S+ seconds)?$/,
  detail: /^Function id '[^']+': DEGRADED function cannot be invoked$/i,
} as const;
