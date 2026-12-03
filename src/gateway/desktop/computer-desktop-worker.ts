import { z } from "zod";
import type { ComputerDesktopSession } from "../../plugins/computer-desktop.js";
import { parseComputerActParamsJSON } from "../../plugins/computer-use-contract.js";

const envelope = z.strictObject({
  desktopId: z.uuid(),
  params: z.unknown().optional(),
  reason: z.string().max(64).optional(),
});

/** Private IPC handles borrow the registered provider's execution owner. */
export function createComputerHostDesktopSessions(
  open: (signal: AbortSignal) => Promise<ComputerDesktopSession>,
) {
  const sessions = new Map<string, ComputerDesktopSession>();
  return {
    async invoke(command: string, paramsJSON: string, signal: AbortSignal): Promise<string> {
      const input = envelope.parse(JSON.parse(paramsJSON));
      signal.throwIfAborted();
      if (command === "desktop.open") {
        if (sessions.has(input.desktopId)) {
          throw new Error("Computer desktop already opened");
        }
        const desktop = await open(signal);
        if (signal.aborted) {
          await desktop.close("open-cancelled");
          signal.throwIfAborted();
        }
        sessions.set(input.desktopId, desktop);
        return JSON.stringify({ ok: true });
      }
      const desktop = sessions.get(input.desktopId);
      if (command === "desktop.close") {
        await desktop?.close(input.reason ?? "viewer-closed");
        sessions.delete(input.desktopId);
        return JSON.stringify({ ok: true });
      }
      if (!desktop) {
        throw new Error("COMPUTER_STALE_OBSERVATION: desktop consumer closed");
      }
      if (command === "desktop.snapshot") {
        return JSON.stringify(await desktop.snapshot(signal));
      }
      if (command === "desktop.act") {
        return JSON.stringify(
          await desktop.act(parseComputerActParamsJSON(JSON.stringify(input.params)), signal),
        );
      }
      throw new Error("Unknown computer desktop operation");
    },
    async close() {
      const results = await Promise.allSettled(
        [...sessions].map(async ([id, desktop]) => {
          await desktop.close("computer-host-stop");
          sessions.delete(id);
        }),
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") {
        throw failure.reason;
      }
    },
  };
}
