import { createSignal, latest } from "solid-js";
import type { AccessRequest } from "./access-host.ts";

export type PendingDevice = {
  operationId: string;
  role: "owner" | "member";
  accountId?: string;
  expiresAtMs: number;
};

/** The Gateway returns only a request that this person may decide, and none once it has expired. */
export async function readPendingDevice(request: AccessRequest): Promise<PendingDevice | null> {
  const { pending } = await request<{ pending: PendingDevice | null }>(
    "openclawId.enrollment.pending",
    {},
  );
  return pending;
}

/** One code check at a time for the whole page, whichever part of it asks. */
export function createDeviceReview(options: {
  open: (operationId?: string) => Promise<void>;
  refresh: () => void;
  /** Takes the keyboard focus when nothing else holds it once the code check closes. */
  home: () => HTMLElement | undefined;
}) {
  const [opening, setOpening] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  return {
    opening,
    failed,
    clear: () => {
      setFailed(false);
    },
    start: async (operationId?: string) => {
      if (latest(opening)) {
        return;
      }
      setFailed(false);
      setOpening(true);
      try {
        await options.open(operationId);
      } catch {
        setFailed(true);
      }
      setOpening(false);
      if (document.activeElement === document.body) {
        options.home()?.focus({ preventScroll: true });
      }
      options.refresh();
    },
  };
}

export type DeviceReview = ReturnType<typeof createDeviceReview>;
