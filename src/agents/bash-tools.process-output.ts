type RunningProcessOutput = {
  prefix: string;
  output: string;
  suffix: string;
};

const controlReplies = new WeakSet<object>();

export function markProcessControl<T extends { details?: unknown }>(result: T): T {
  if (result.details && typeof result.details === "object") {
    controlReplies.add(result.details);
  }
  return result;
}

export function isProcessControl(details: unknown): boolean {
  return Boolean(details && typeof details === "object" && controlReplies.has(details));
}

const runningOutput = new WeakMap<object, RunningProcessOutput>();

export function markRunningProcessOutput(
  details: object,
  text: string,
  prefix: string,
  output: string,
): void {
  if (output && text.startsWith(prefix + output)) {
    runningOutput.set(details, {
      prefix,
      output,
      suffix: text.slice(prefix.length + output.length),
    });
  }
}

export function readRunningProcessOutput(details: unknown): RunningProcessOutput | undefined {
  return details && typeof details === "object" ? runningOutput.get(details) : undefined;
}
