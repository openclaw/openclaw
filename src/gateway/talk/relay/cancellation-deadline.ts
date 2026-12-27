import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import { relaySessions, type RelaySession } from "./state.js";

const getTurnBoundCancellationDrainMs = () =>
  resolveTimeoutMs("gateway.turn-bound-cancellation-drain", 1_000);
const STALE_OUTPUT_FENCE_MAX_MS = 30_000;

export function scheduleRelayCancellationDeadline(
  session: RelaySession,
  params: { turnId: string; reason: string; terminalEpoch: number },
): void {
  setTimeout(() => {
    if (
      relaySessions.get(session.id) !== session ||
      session.toolResultEpoch !== params.terminalEpoch ||
      session.outputOwnership.phase !== "cancelling"
    ) {
      return;
    }
    const fenceId = session.outputOwnership.completeCancellationLocally();
    if (fenceId === undefined) {
      return;
    }
    session.context.logGateway.warn(
      `talk relay: provider did not confirm output cancellation within ${getTurnBoundCancellationDrainMs()}ms; keeping the session open and discarding stale output (reason=${params.reason}, turnId=${params.turnId})`,
    );
    setTimeout(() => {
      if (
        relaySessions.get(session.id) === session &&
        session.outputOwnership.isDiscarding(fenceId)
      ) {
        session.failSession("Realtime provider never ended a cancelled response. Reconnecting.");
      }
    }, STALE_OUTPUT_FENCE_MAX_MS).unref();
  }, getTurnBoundCancellationDrainMs()).unref();
}
