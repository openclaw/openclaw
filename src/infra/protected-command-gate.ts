import type { Writable } from "node:stream";
import {
  isValidProtectedCommandInput,
  writeProtectedCommandInput,
} from "./protected-command-input.js";

export type ProtectedCommandBinding = Readonly<{
  approvalId: string;
  requesterId: string;
  hostId: string;
  executable: string;
  argv: readonly string[];
  cwd: string;
}>;

type Result = Awaited<ReturnType<typeof writeProtectedCommandInput>> | "denied";

function matches(a: ProtectedCommandBinding, b: ProtectedCommandBinding): boolean {
  return (
    a.approvalId === b.approvalId &&
    a.requesterId === b.requesterId &&
    a.hostId === b.hostId &&
    a.executable === b.executable &&
    a.cwd === b.cwd &&
    a.argv.length === b.argv.length &&
    a.argv.every((arg, index) => arg === b.argv[index])
  );
}

// These dependencies belong to the Gateway approval/execution owner, not the
// submitter. This gate does not grant approval or open a process itself.
export function createProtectedCommandGate(options: {
  approved: ProtectedCommandBinding;
  expiresAtMs: number;
  consumeAllowOnce: (binding: ProtectedCommandBinding) => Promise<boolean>;
  assertCurrent: (binding: ProtectedCommandBinding) => void;
  openApprovedStdin: (binding: ProtectedCommandBinding) => Writable;
}) {
  const approved = Object.freeze({
    ...options.approved,
    argv: Object.freeze([...options.approved.argv]),
  });
  const { expiresAtMs, consumeAllowOnce, assertCurrent, openApprovedStdin } = options;
  const cancellation = new AbortController();
  let claimed = false;
  const isCurrent = () =>
    !cancellation.signal.aborted && Number.isFinite(expiresAtMs) && Date.now() < expiresAtMs;
  return {
    cancel: () => cancellation.abort(),
    async submit(
      submitted: ProtectedCommandBinding,
      input: Buffer,
      assertSubmitterCurrent?: () => void,
    ): Promise<Result> {
      try {
        if (claimed || !isCurrent() || !matches(approved, submitted)) {
          return "denied";
        }
        if (!isValidProtectedCommandInput(input)) {
          return "invalid";
        }
        claimed = true;
        try {
          assertSubmitterCurrent?.();
          assertCurrent(approved);
          if (!(await consumeAllowOnce(approved)) || !isCurrent()) {
            return "denied";
          }
          assertSubmitterCurrent?.();
          assertCurrent(approved);
        } catch {
          return "denied";
        }
        try {
          return await writeProtectedCommandInput(
            openApprovedStdin(approved),
            input,
            cancellation.signal,
          );
        } catch {
          return "unconfirmed";
        }
      } finally {
        input.fill(0);
      }
    },
  };
}
