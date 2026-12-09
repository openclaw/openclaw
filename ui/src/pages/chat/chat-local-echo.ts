// The durable user row can carry the send identity without a run id in its envelope.
export function matchesSequencedLocalEcho(
  runId: string,
  event: { clientRunId?: string | null; runId?: string | null },
  incoming: { id: string | null; sendId: string | null; isImported: boolean },
): boolean {
  const explicit = event.clientRunId ?? event.runId;
  return explicit != null
    ? explicit === runId
    : Boolean(!incoming.isImported && incoming.id && incoming.sendId === runId);
}
