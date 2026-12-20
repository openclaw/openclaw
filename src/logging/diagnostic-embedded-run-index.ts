export function resolveCurrentDiagnosticRun<TOwner extends { runId: string; sequence: number }>(
  owners: Iterable<TOwner>,
): TOwner | undefined {
  let currentOwner: TOwner | undefined;
  for (const owner of owners) {
    if (!currentOwner || owner.sequence > currentOwner.sequence) {
      currentOwner = owner;
    }
  }
  return currentOwner;
}
