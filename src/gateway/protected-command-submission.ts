import { randomUUID } from "node:crypto";
import { isValidProtectedCommandInput } from "../infra/protected-command-input.js";
import type { createGatewayProtectedCommandGate } from "./protected-command-approval.js";

type Gate = NonNullable<ReturnType<typeof createGatewayProtectedCommandGate>>;
type Binding = Parameters<Gate["submit"]>[0];
type Status = Awaited<ReturnType<Gate["submit"]>>;
type Submitter = Readonly<{ profileId: string; assertCurrent: () => void }>;
type Entry = {
  binding: Binding;
  gate: Gate;
  expiresAtMs: number;
  claimed: boolean;
  finish: (status: Status) => void;
};

const MAX_PENDING = 128;

// Owned by the Gateway, not by the agent or the question manager. The caller
// passes a profile from authenticated admission, never from submission data.
export function createProtectedCommandSubmissions() {
  const entries = new Map<string, Entry>();
  let closed = false;
  const drop = (id: string, entry: Entry) => {
    entry.gate.cancel();
    entry.finish(entry.claimed ? "unconfirmed" : "denied");
    entries.delete(id);
  };
  return {
    issue(options: { binding: Binding; gate: Gate; expiresAtMs: number }) {
      const now = Date.now();
      for (const [id, entry] of entries) {
        if (entry.expiresAtMs <= now) {
          drop(id, entry);
        }
      }
      if (
        closed ||
        entries.size >= MAX_PENDING ||
        !Number.isFinite(options.expiresAtMs) ||
        options.expiresAtMs <= now ||
        [...entries.values()].some(
          (entry) => entry.binding.approvalId === options.binding.approvalId,
        )
      ) {
        return null;
      }
      const id = `stdin_${randomUUID().replaceAll("-", "")}`;
      const binding = { ...options.binding, argv: [...options.binding.argv] };
      const settlement = Promise.withResolvers<Status>();
      const entry = { ...options, binding, claimed: false, finish: settlement.resolve };
      entries.set(id, entry);
      return {
        id,
        result: settlement.promise,
        cancel() {
          if (entries.get(id) === entry) {
            drop(id, entry);
          }
        },
      };
    },
    async submit(id: string, submitter: Submitter, input: Buffer): Promise<Status> {
      try {
        const entry = entries.get(id);
        if (!entry || entry.binding.requesterId !== submitter.profileId || entry.claimed) {
          return "denied";
        }
        if (entry.expiresAtMs <= Date.now()) {
          drop(id, entry);
          return "denied";
        }
        if (!isValidProtectedCommandInput(input)) {
          return "invalid";
        }
        try {
          submitter.assertCurrent();
        } catch {
          return "denied";
        }
        entry.claimed = true;
        try {
          const status = await entry.gate.submit(entry.binding, input, submitter.assertCurrent);
          entry.finish(status);
          return status;
        } catch {
          entry.finish("unconfirmed");
          return "unconfirmed";
        } finally {
          if (entries.get(id) === entry) {
            drop(id, entry);
          }
        }
      } finally {
        input.fill(0);
      }
    },
    close() {
      closed = true;
      for (const [id, entry] of entries) {
        drop(id, entry);
      }
    },
  };
}
