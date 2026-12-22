export function exactToolAvailabilityError(params: {
  code: "unsupported" | "runtime-unavailable";
  isolatedCompletion: boolean;
  message: string;
}): Error {
  if (!params.isolatedCompletion) {
    return new Error(params.message);
  }
  return Object.assign(new Error(params.message), {
    name: "IsolatedCompletionRuntimeError",
    code: params.code,
  });
}
