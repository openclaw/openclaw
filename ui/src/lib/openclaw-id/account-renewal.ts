// Keeps this origin's OpenClaw ID account signed in. Shortly before its ID token expires, the
// Gateway redeems the stored refresh token at the issuer (which serves no CORS) for a new ID
// token and a rotated refresh token. The issuer ending the sign-in (sign-out, revocation)
// forgets the account; an unreachable Gateway or issuer leaves it for the next connection.
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import {
  readOpenClawIdSignOutGeneration,
  renewableOpenClawIdAccount,
  settleOpenClawIdRenewal,
  subscribeOpenClawIdAccount,
} from "./account.ts";
import { signedInIssuer } from "./browser-sign-out.ts";
import type { OpenClawIdSignedIn, OpenClawIdStatusResult } from "./types.ts";
import { openClawIdErrorCode } from "./ui-error.ts";

/** How long before the ID token expires it is renewed. */
const RENEW_BEFORE_MS = 5 * 60_000;
// One tab renews at a time; the issuer revokes the whole chain when a rotated token is reused.
const RENEWAL_LOCK = "openclaw.openclawId.renewal";

type SignInRoute = NonNullable<OpenClawIdStatusResult["accountSignIn"]>;
type Renewed = {
  account: Omit<OpenClawIdSignedIn, "idToken" | "refreshToken">;
  idToken: string;
  refreshToken?: string;
};

// The loopback popup's sign-in answers on openclawId.authority, a personal sign-in's on
// openclawId.account (see the Gateway's handleAccount and handleDeviceAccount).
function requestSignIn<T>(
  client: GatewayBrowserClient,
  route: SignInRoute,
  action: "refresh" | "revoke",
  refreshToken: string,
): Promise<T> {
  return route === "popup"
    ? client.request<T>("openclawId.authority", { action: `account_${action}`, refreshToken })
    : client.request<T>("openclawId.account", { action: `device_${action}`, refreshToken });
}

/** Asks the Gateway to revoke a refresh token this browser is discarding. */
export async function revokeOpenClawIdRefreshToken(
  client: GatewayBrowserClient,
  route: SignInRoute,
  refreshToken: string,
): Promise<void> {
  await requestSignIn(client, route, "revoke", refreshToken);
}

// Runs `task` while holding the renewal lock in every tab of this origin. Web Locks need a
// secure context; on a plain-HTTP origin two tabs renewing at once can end the sign-in.
function withRenewalLock(task: () => Promise<void>): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? locks.request(RENEWAL_LOCK, task) : task();
}

type RenewalTarget = { client: GatewayBrowserClient; route: SignInRoute; issuer: string };

const trimSlash = (value: string) => value.replace(/\/+$/, "");

// Whether the stored sign-in came from the issuer this Gateway signs in with. A refresh token
// is never sent to another issuer, which would answer invalid_grant and end the sign-in.
function fromIssuer(account: OpenClawIdSignedIn, issuer: string): boolean {
  try {
    return trimSlash(signedInIssuer(account.idToken)) === trimSlash(issuer);
  } catch {
    return false;
  }
}

async function renew({ client, route, issuer }: RenewalTarget): Promise<void> {
  await withRenewalLock(async () => {
    const current = renewableOpenClawIdAccount();
    // Another tab may have renewed it while this one waited for the lock.
    if (
      !current?.refreshToken ||
      current.exp * 1000 - RENEW_BEFORE_MS > Date.now() ||
      !fromIssuer(current, issuer)
    ) {
      return;
    }
    const signOutGeneration = readOpenClawIdSignOutGeneration();
    try {
      const renewed = await requestSignIn<Renewed>(client, route, "refresh", current.refreshToken);
      settleOpenClawIdRenewal(
        current,
        {
          ...renewed.account,
          idToken: renewed.idToken,
          ...(renewed.refreshToken ? { refreshToken: renewed.refreshToken } : {}),
        },
        signOutGeneration,
      );
    } catch (error) {
      if (openClawIdErrorCode(error) === "signed_out") {
        settleOpenClawIdRenewal(current, null, signOutGeneration);
      }
    }
  });
}

/**
 * Renews the stored account on the admitted Gateway connection before its ID token expires,
 * and right away when it already has. Returns the function that stops renewing.
 */
export function bindOpenClawIdAccountRenewal(gateway: ApplicationGateway): () => void {
  let client: GatewayBrowserClient | null = null;
  let target: RenewalTarget | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    const stored = renewableOpenClawIdAccount();
    if (!target || target.client !== client || !stored || !fromIssuer(stored, target.issuer)) {
      return;
    }
    const scheduled = target;
    // A renewal publishes the new account, which schedules the next one. A failed renewal waits
    // for the next connection rather than retrying.
    timer = setTimeout(
      () => {
        if (target === scheduled) {
          void renew(scheduled);
        }
      },
      Math.max(0, stored.exp * 1000 - RENEW_BEFORE_MS - Date.now()),
    );
  };
  const reconcile = () => {
    const snapshot = gateway.snapshot;
    const next = snapshot.phase === "connected" ? snapshot.client : null;
    if (next === client) {
      return;
    }
    client = next;
    target = null;
    clearTimeout(timer);
    if (!next) {
      return;
    }
    void next
      .request<OpenClawIdStatusResult>("openclawId.status", {})
      .then((status) => {
        const route = status.accountSignIn;
        const issuer = status.services.issuerUrl;
        if (client === next && route && issuer) {
          target = { client: next, route, issuer };
          schedule();
        }
      })
      .catch(() => {
        /* OpenClaw ID off or unreachable: nothing to renew on this connection. */
      });
  };
  const stops = [gateway.subscribe(reconcile), subscribeOpenClawIdAccount(schedule)];
  reconcile();
  return () => {
    client = null;
    clearTimeout(timer);
    stops.forEach((stop) => stop());
  };
}
