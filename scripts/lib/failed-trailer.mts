export function writeFailedTrailer(
  tool: string,
  exitCode: number | string | null | undefined,
  log: (value: unknown) => void = console.error,
): void {
  if (typeof exitCode === "number" && exitCode !== 0) {
    log(`[${tool}] FAILED (exit ${exitCode})`);
  }
}

function normalizeExitCode(exitCode: number | string | null | undefined): number {
  if (typeof exitCode === "number") {
    return exitCode;
  }
  if (exitCode === null || exitCode === undefined || exitCode === "") {
    return 0;
  }
  const parsed = Number(exitCode);
  return Number.isFinite(parsed) ? parsed : 1;
}

function writeExitTrailer(
  tool: string,
  exitCode: number | string | null | undefined,
  log: (value: unknown) => void = console.error,
): void {
  const code = normalizeExitCode(exitCode);
  log(`[${tool}] EXIT ${code}`);
  writeFailedTrailer(tool, code, log);
}

export async function runWithFailedTrailer(
  tool: string,
  run: () => void | Promise<void>,
  log: (value: unknown) => void = console.error,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    log(error);
    process.exitCode = 1;
  }
  writeExitTrailer(tool, process.exitCode, log);
}
