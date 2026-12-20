import type { Writable } from "node:stream";
import {
  createProtectedCommandGate,
  type ProtectedCommandBinding,
} from "../infra/protected-command-gate.js";
import type { ExecApprovalManager } from "./exec-approval-manager.js";

function sameArgv(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return a !== undefined && a.length === b.length && b.every((arg, index) => arg === a[index]);
}

// Internal adapter for an admitted foreground operation. The operation owner
// must register an approval explicitly describing the protected stdin handoff
// and supply its current-authority check and output-suppressed executor.
export function createGatewayProtectedCommandGate(options: {
  manager: ExecApprovalManager;
  claim: symbol;
  approved: ProtectedCommandBinding;
  assertCurrent: () => void;
  openApprovedStdin: (binding: ProtectedCommandBinding) => Writable;
}) {
  const { manager, claim, assertCurrent, openApprovedStdin } = options;
  const approved = Object.freeze({
    ...options.approved,
    argv: Object.freeze([...options.approved.argv]),
  });
  const record = manager.getLocalSnapshot(approved.approvalId);
  if (!record || !manager.isProtectedStdinClaim(record, claim)) {
    return null;
  }
  const expiresAtMs = record.expiresAtMs;
  const checkBinding = () => {
    assertCurrent();
    const live = manager.getLocalSnapshot(approved.approvalId);
    if (
      live !== record ||
      live.expiresAtMs !== expiresAtMs ||
      live.requestedByProfileId !== approved.requesterId ||
      approved.hostId !== "gateway" ||
      live.request.host !== approved.hostId ||
      live.request.nodeId != null ||
      live.request.resolvedPath !== approved.executable ||
      live.request.cwd !== approved.cwd ||
      !sameArgv(live.request.commandArgv, [approved.executable, ...approved.argv])
    ) {
      throw new Error("Protected input approval binding changed");
    }
  };
  return createProtectedCommandGate({
    approved,
    expiresAtMs,
    assertCurrent: checkBinding,
    consumeAllowOnce: (binding) =>
      manager.consumeAllowOnce(binding.approvalId, "protected-command-stdin", claim),
    openApprovedStdin,
  });
}
