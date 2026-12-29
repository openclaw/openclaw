import { createSignal, latest } from "solid-js";
import type { AccessRequest } from "./access-host.ts";

export type PendingDevice = {
  operationId: string;
  role: "owner" | "member";
  accountId?: string;
  expiresAtMs: number;
};

export async function readPendingDevice(request: AccessRequest): Promise<PendingDevice | null> {
  const { pending } = await request<{ pending: PendingDevice | null }>(
    "openclawId.enrollment.pending",
    {},
  );
  return pending;
}

export function createDeviceReview(options: {
  open: (operationId?: string) => Promise<void>;
  refresh: () => void;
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
