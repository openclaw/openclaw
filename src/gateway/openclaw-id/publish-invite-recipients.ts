import {
  bytesToHex,
  sha256,
  signDiscoveryRequest,
  type Ed25519PublicKey,
  type InviteAudience,
  type StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";

export function createInviteRecipientPublisher(params: {
  current: () => StoredClaw | undefined;
  issuer: () => string | undefined;
  signer: (pub: Ed25519PublicKey) => Promise<{ signer: StatementSigner }>;
  signal: () => AbortSignal;
  warn: (message: string) => void;
}) {
  let sent: string | undefined;
  let inFlight: Promise<boolean> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let changed = false;
  let publishedAt = 0;

  async function drain() {
    do {
      changed = false;
      const record = params.current();
      const issuer = params.issuer();
      if (!issuer || !record?.authority || !record.binding) {
        return false;
      }
      const signal = params.signal();
      if (signal.aborted) {
        return false;
      }
      const recipients: Record<string, { audience: InviteAudience; expires: number }> = {};
      for (const { cap, status } of Object.values(record.authority.invites)) {
        if (status !== "consumed" && cap.expires_at > Date.now() / 1000) {
          recipients[cap.invite_id + "." + cap.secret_hash] = {
            audience: cap.audience,
            expires: cap.expires_at,
          };
        }
      }
      const url = new URL(`/invite-recipients/${record.claw_id}`, issuer);
      const identity = JSON.stringify([url.href, record.binding.body.binding_seq, recipients]);
      if (identity === sent) {
        continue;
      }
      const { signer } = await params.signer(record.binding.body.k_gw);
      publishedAt = Math.max(Date.now(), publishedAt + 1);
      const body = JSON.stringify({ at: publishedAt, recipients });
      const digest = bytesToHex(await sha256(new TextEncoder().encode(body)));
      const signature = await signDiscoveryRequest(
        {
          method: "GET",
          path: `/v1/claws/${record.claw_id}/registration?invite_recipients=${digest}`,
          body: new Uint8Array(),
          ts: Math.floor(publishedAt / 1000),
        },
        signer,
      );
      sent = undefined;
      const response = await fetch(url, {
        method: "PUT",
        body,
        headers: { "content-type": "application/json", "openclaw-signature": signature },
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        redirect: "error",
      });
      if (response.status !== 204) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (signal.aborted) {
        return false;
      }
      sent = identity;
    } while (changed);
    clearTimeout(retry);
    retry = undefined;
    return true;
  }

  function sync(): Promise<boolean> {
    changed = true;
    if (!inFlight) {
      const signal = params.signal();
      inFlight = Promise.resolve()
        .then(drain)
        .catch(() => {
          if (signal.aborted) {
            return false;
          }
          params.warn(
            "openclaw-id: could not publish private invite recipients; retrying automatically. Check gateway.openclawId.issuerUrl and upgrade the issuer if needed; recipient snapshots require durable HTTP 204 acknowledgment",
          );
          if (!retry) {
            retry = setTimeout(() => {
              retry = undefined;
              void sync();
            }, 30_000);
            retry.unref();
          }
          return false;
        })
        .then((ready) => {
          inFlight = undefined;
          return changed && !retry && !params.signal().aborted ? sync() : ready;
        });
    }
    return inFlight;
  }

  return {
    sync,
    stop() {
      clearTimeout(retry);
      retry = undefined;
      sent = undefined;
      changed = false;
    },
  };
}
