type ProcessOutput = {
  prefix: string;
  failurePrefix: string;
  output: string;
  suffix: string;
  recovery: string;
};

const controlReplies = new WeakSet<object>();

export function markProcessControl<T extends { details?: unknown }>(result: T): T {
  if (result.details && typeof result.details === "object") {
    controlReplies.add(result.details);
  }
  return result;
}

export function markProcessControlError(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  controlReplies.add(failure);
  return failure;
}

export function isProcessControl(details: unknown): boolean {
  return Boolean(details && typeof details === "object" && controlReplies.has(details));
}

const processOutput = new WeakMap<object, ProcessOutput>();

export function markProcessOutput(
  details: object,
  text: string,
  prefix: string,
  output: string,
  recovery = "",
  failurePrefix = prefix,
): void {
  if (output && text.startsWith(prefix + output)) {
    processOutput.set(details, {
      prefix,
      failurePrefix,
      output,
      recovery,
      suffix: text.slice(prefix.length + output.length),
    });
  } else {
    // A poll or log with no command output contains only process guidance.
    controlReplies.add(details);
  }
}

export function readProcessOutput(details: unknown): ProcessOutput | undefined {
  return details && typeof details === "object" ? processOutput.get(details) : undefined;
}
