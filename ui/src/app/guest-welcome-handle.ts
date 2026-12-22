import { isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import type { ApplicationGateway, ApplicationGatewaySnapshot } from "./gateway.ts";
import { isRestrictedSessionGuest } from "./operator-access.ts";

export const GUEST_WELCOME_ENSURE_METHOD = "visitor-access.welcome.ensure";

/** Guest welcome owns the landing for restricted guests on Gateways that offer it. */
export function guestWelcomeApplies(snapshot: Pick<ApplicationGatewaySnapshot, "hello">): boolean {
  return (
    isGatewayMethodAdvertised(snapshot, GUEST_WELCOME_ENSURE_METHOD) === true &&
    isRestrictedSessionGuest(snapshot.hello?.auth ?? null)
  );
}

export type GuestWelcomePresentation =
  | { kind: "hidden" }
  | { kind: "pending" }
  | { kind: "failed"; message: string | null };

export type GuestWelcomeOptions = {
  gateway: Pick<ApplicationGateway, "snapshot" | "subscribe" | "connection">;
  isHomeLanding: () => Promise<boolean>;
  openSession: (sessionKey: string, agentId: string) => void;
};

type GuestWelcomeOwner = {
  readonly presentation: GuestWelcomePresentation;
  retry(): void;
  subscribe(listener: () => void): () => void;
  start(): () => void;
};

const HIDDEN: GuestWelcomePresentation = { kind: "hidden" };

export function createGuestWelcome(options: GuestWelcomeOptions) {
  let owner: GuestWelcomeOwner | undefined;
  let loading = false;
  let stopped = false;
  let stopOwner: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const load = async () => {
    if (
      loading ||
      isGatewayMethodAdvertised(options.gateway.snapshot, GUEST_WELCOME_ENSURE_METHOD) !== true
    ) {
      return;
    }
    loading = true;
    try {
      const { GuestWelcome } = await import("./guest-welcome.ts");
      if (!stopped) {
        owner = new GuestWelcome(options);
        owner.subscribe(() => listeners.forEach((listener) => listener()));
        stopOwner = owner.start();
      }
    } catch {
      loading = false;
    }
  };
  return {
    get presentation(): GuestWelcomePresentation {
      return owner?.presentation ?? HIDDEN;
    },
    retry: () => owner?.retry(),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(): () => void {
      const stopGateway = options.gateway.subscribe(() => void load());
      void load();
      return () => {
        stopped = true;
        stopGateway();
        stopOwner?.();
      };
    },
  };
}

export type GuestWelcomeHandle = ReturnType<typeof createGuestWelcome>;
