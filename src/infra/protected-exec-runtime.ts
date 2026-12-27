import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ProtectedCommandBinding } from "./protected-command-gate.js";

type Command = Omit<ProtectedCommandBinding, "hostId" | "requesterId"> & { runId: string };
type Outcome = { status: "exited"; exitCode: number } | { status: "unconfirmed" | "denied" };
type Open = (
  command: Command & {
    assertCurrent: () => void;
    revalidate: () => Promise<void>;
    send: (text: string) => Promise<void>;
    signal?: AbortSignal;
  },
) => Promise<Outcome>;

const runtime = resolveGlobalSingleton(Symbol.for("openclaw.protectedExecRuntime"), () => ({
  owners: new Set<Open>(),
  reservations: new Map<string, Command>(),
}));

export function bindProtectedExecRuntime(open: Open): () => void {
  runtime.owners.add(open);
  return () => {
    runtime.owners.delete(open);
  };
}

export function getProtectedExecRuntime(): Open | undefined {
  if (runtime.owners.size !== 1) {
    return undefined;
  }
  const open = [...runtime.owners][0];
  return (
    open &&
    ((command) =>
      runtime.owners.size === 1 && runtime.owners.has(open)
        ? open(command)
        : Promise.resolve({ status: "denied" }))
  );
}

export async function withProtectedExecReservation<T>(
  command: Command,
  register: () => Promise<T>,
): Promise<T> {
  if (runtime.reservations.has(command.approvalId) || runtime.reservations.size >= 128) {
    throw new Error("Protected exec approval reservation unavailable");
  }
  runtime.reservations.set(command.approvalId, command);
  try {
    return await register();
  } finally {
    runtime.reservations.delete(command.approvalId);
  }
}

export function readProtectedExecReservation(id: string | null): Command | undefined {
  return id ? runtime.reservations.get(id) : undefined;
}
