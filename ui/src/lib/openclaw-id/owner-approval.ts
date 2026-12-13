import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { sleepWithAbort } from "@openclaw/retry";
import {
  bytesToHex,
  MEMBER_BROWSER_REQUEST_TTL_SECONDS,
  fingerprint,
  formatEd25519PublicKey,
  generateEphemeralKey,
  hexToBytes,
  isEd25519PublicKey,
  isIrohEndpointKey,
  isNodeDescription,
  isRandomId,
  ownerDeviceCertBody,
  sasCode,
  sasSharedSecret,
  sasTranscript,
  sealHandoff,
  signStatement,
  verifySasCommitment,
  type EphemeralKey,
  type JsonValue,
  type MailboxMessage,
  type MailboxPayload,
  type NodeDescription,
  type ReceiveMailResponse,
  type SasStart,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createDeviceMail, readOwnerApprovalContext, type DeviceMail } from "./device-mail.ts";
import type { OpenClawIdRecoveryUse } from "./types.ts";

type Attempt = {
  start: SasStart;
  commitment: string;
  sender: string;
  member?: { name: string; email: string | null; location: string | null };
  expires: number;
  receivedAt: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
  ephemeral: EphemeralKey;
  secret?: Uint8Array;
  transcript?: Uint8Array;
  code?: string;
  busy: boolean;
  error?: string;
  submissionStarted?: boolean;
  sealed?: Awaited<ReturnType<typeof sealHandoff>>;
  cancelled?: boolean;
};
export type OwnerApprovalRequest = {
  id: string;
  label: string;
  member?: { name: string; email: string | null; location: string | null };
  tools?: { commands: string[]; caps: string[] };
  code?: string;
  busy: boolean;
  error?: string;
  expired?: boolean;
  uncertain?: boolean;
  memberDevice?: { accountId: string; peerKey: string };
};
export type OwnerApprovalState = {
  requests: OwnerApprovalRequest[];
  error: string | null;
  ready: boolean;
  hostname?: string;
};

const now = () => Math.floor(Date.now() / 1000);

function appNode(
  value: unknown,
  devicePeerKey: string,
): { peer_key: string; description: NodeDescription } | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  // SAFETY: the guard above rejected non-objects, null and arrays.
  const { peer_key, description, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length > 0 ||
    !isIrohEndpointKey(peer_key) ||
    peer_key === devicePeerKey ||
    !isNodeDescription(description)
  ) {
    return null;
  }
  return { peer_key, description };
}
const expiredRequest = "This device request expired or was cancelled.";
const reconnecting = "Reconnecting to the Gateway. Try again in a moment.";
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 15_000;

export function createOwnerApproval(
  initialClient: GatewayBrowserClient,
  onRequest: (request: OwnerApprovalRequest) => void,
  onKitUsed: (device: string | undefined) => void = () => {},
  onMemberDeviceAdded: (recoveryUse: OpenClawIdRecoveryUse | undefined) => void = () => {},
) {
  const abort = new AbortController();
  let client = initialClient;
  const attempts = new Map<string, Attempt>();
  const expiredRequests = new Map<string, OwnerApprovalRequest>();
  const listeners = new Set<() => void>();
  let mail: DeviceMail | undefined;
  let error: string | null = null;
  let cursor = "0";
  let hostname: string | undefined;
  let started = false;
  let ownsLock = false;
  let polling = false;
  let held = false;
  let wake: (() => void) | undefined;
  const lifetime = Promise.withResolvers<void>();
  const publish = () => listeners.forEach((listener) => listener());
  const projectRequest = (id: string, a: Attempt): OwnerApprovalRequest => ({
    id,
    label: a.start.label,
    member: a.member,
    ...(a.start.node
      ? {
          tools: {
            commands: [...a.start.node.description.commands],
            caps: [...a.start.node.description.caps],
          },
        }
      : {}),
    code: a.code,
    busy: a.busy,
    error: a.error ?? (a.expires <= now() ? expiredRequest : undefined),
    expired: a.expires <= now(),
    uncertain: Boolean(a.submissionStarted && a.error),
    memberDevice:
      a.submissionStarted && a.error && a.start.member_account_id
        ? { accountId: a.start.member_account_id, peerKey: a.start.peer_key }
        : undefined,
  });
  const drop = (id: string, force = false) => {
    const attempt = attempts.get(id);
    if (attempt?.busy && !force) {
      attempt.cancelled = true;
      publish();
      return;
    }
    clearTimeout(attempt?.expiryTimer);
    attempt?.secret?.fill(0);
    attempts.delete(id);
    publish();
  };
  const expire = (id: string) => {
    const attempt = attempts.get(id);
    if (!attempt) {
      return;
    }
    clearTimeout(attempt.expiryTimer);
    const remaining = attempt.expires * 1000 - Date.now();
    if (remaining > 0) {
      attempt.expiryTimer = setTimeout(() => expire(id), remaining);
      return;
    }
    if (!attempt.busy) {
      expiredRequests.set(id, projectRequest(id, attempt));
    }
    drop(id);
  };
  const send = async (
    attempt: Attempt,
    step: "accept" | "sealed" | "abort",
    data: Record<string, unknown>,
  ) => {
    abort.signal.throwIfAborted();
    await mail!.call("send", {
      to: attempt.sender,
      payload: {
        kind: "enrollment",
        request_id: attempt.start.request_id,
        step,
        data: {
          ...data,
          ...(attempt.start.member_account_id
            ? { member_account_id: attempt.start.member_account_id }
            : {}),
        },
      },
    });
  };

  const startAttempt = async (
    message: MailboxMessage,
    payload: Extract<MailboxPayload, { kind: "enrollment" }>,
  ) => {
    const d = payload.data;
    if (
      attempts.has(payload.request_id) ||
      !isRandomId(payload.request_id) ||
      message.received_at <
        now() - (d.member_account_id ? MEMBER_BROWSER_REQUEST_TTL_SECONDS : 300) ||
      message.received_at > now() + 30 ||
      d.claw_id !== mail!.clawId ||
      !isEd25519PublicKey(d.device_pub) ||
      !isIrohEndpointKey(d.peer_key) ||
      typeof d.label !== "string" ||
      d.label.length < 1 ||
      d.label.length > 64 ||
      typeof d.commit !== "string" ||
      !/^[a-f0-9]{64}$/.test(d.commit)
    ) {
      return;
    }
    const expires = d.member_account_id ? d.expires_at : message.received_at + 300;
    if (
      typeof expires !== "number" ||
      !Number.isSafeInteger(expires) ||
      expires <= now() ||
      expires >
        message.received_at + (d.member_account_id ? MEMBER_BROWSER_REQUEST_TTL_SECONDS : 300)
    ) {
      return;
    }
    const node = appNode(d.node, d.peer_key);
    if (node === null) {
      return;
    }
    const sender = await fingerprint(d.device_pub);
    if (message.from.device_fp !== sender) {
      return;
    }
    let member: Attempt["member"];
    if (d.member_account_id !== undefined) {
      if (typeof d.member_account_id !== "string" || !d.member_account_id || node) {
        return;
      }
      const ctx = await readOwnerApprovalContext(client);
      const current = ctx.link.members?.find((m) => m.accountId === d.member_account_id);
      if (!current || !mail!.own.body.caps.includes("manage_members")) {
        return;
      }
      member = {
        name: current.displayName || current.email || "Member",
        email: current.email,
        location:
          typeof message.location_hint === "string" ? message.location_hint.slice(0, 256) : null,
      };
    }
    const attempt: Attempt = {
      member,
      start: {
        request_id: payload.request_id,
        claw_id: mail!.clawId,
        device_pub: d.device_pub,
        peer_key: d.peer_key,
        label: d.label,
        ...(node ? { node } : {}),
        ...(typeof d.member_account_id === "string"
          ? { member_account_id: d.member_account_id }
          : {}),
      },
      commitment: d.commit,
      sender,
      expires,
      receivedAt: message.received_at,
      ephemeral: await generateEphemeralKey(),
      busy: false,
    };
    abort.signal.throwIfAborted();
    const replaces = (previous: Attempt) =>
      previous.sender === sender ||
      (typeof d.member_account_id === "string" &&
        previous.start.member_account_id === d.member_account_id);
    const previous = [...attempts].filter(([, a]) => replaces(a));
    if (
      previous.some(([, a]) => a.busy || a.submissionStarted || a.receivedAt > message.received_at)
    ) {
      return;
    }
    if (attempts.size - previous.length >= 16) {
      return;
    }
    for (const [id] of previous) {
      drop(id);
    }
    expiredRequests.clear();
    attempts.set(payload.request_id, attempt);
    expire(payload.request_id);
    try {
      await send(attempt, "accept", {
        eph_pub: bytesToHex(attempt.ephemeral.publicKey),
        device_pub: formatEd25519PublicKey(mail!.signer.publicKey),
      });
    } catch (failure) {
      drop(payload.request_id);
      throw failure;
    }
    publish();
    onRequest(projectRequest(payload.request_id, attempt));
  };

  const receive = async (message: MailboxMessage) => {
    const p = message.payload;
    if (p.kind === "notice" && message.claw_id === mail!.clawId) {
      if (p.event === "kit_used") {
        const ctx = await readOwnerApprovalContext(client);
        onKitUsed(ctx.link.ownerDevices?.find((device) => device.deviceFp === p.ref)?.label);
      } else if (p.event === "member_device_added") {
        const ctx = await readOwnerApprovalContext(client);
        abort.signal.throwIfAborted();
        const use = ctx.link.recoveryUses?.findLast((entry) => entry.peerFp === p.ref);
        const device = ctx.link.members
          ?.find((member) => member.accountId === use?.accountId)
          ?.devices?.find((entry) => entry.peerKey === use?.peerKey);
        onMemberDeviceAdded(device?.approvedBy?.kind === "member_recovery_kit" ? use : undefined);
      }
      return;
    }
    if (p.kind !== "enrollment" || message.claw_id !== mail!.clawId) {
      return;
    }
    if (p.step === "start") {
      await startAttempt(message, p);
      return;
    }
    const attempt = attempts.get(p.request_id);
    if (!attempt || message.from.device_fp !== attempt.sender) {
      return;
    }
    if (p.step === "abort") {
      drop(p.request_id);
      return;
    }
    if (p.step !== "key" || attempt.code || attempt.expires <= now()) {
      return;
    }
    if (typeof p.data.eph_pub !== "string" || !/^[a-f0-9]{64}$/.test(p.data.eph_pub)) {
      drop(p.request_id);
      return;
    }
    const ephemeralN = hexToBytes(p.data.eph_pub);
    if (!(await verifySasCommitment(attempt.commitment, ephemeralN, attempt.start))) {
      await send(attempt, "abort", { reason: "commitment_mismatch" });
      drop(p.request_id);
      return;
    }
    try {
      attempt.secret = await sasSharedSecret(attempt.ephemeral, ephemeralN);
    } catch {
      drop(p.request_id);
      return;
    }
    attempt.transcript = await sasTranscript({
      start: attempt.start,
      commit: attempt.commitment,
      ephemeralPublicE: attempt.ephemeral.publicKey,
      ephemeralPublicN: ephemeralN,
      devicePubE: formatEd25519PublicKey(mail!.signer.publicKey),
    });
    attempt.code = await sasCode(attempt.secret, attempt.transcript);
    abort.signal.throwIfAborted();
    publish();
  };

  const finishAdmitted = async () => {
    const pending = [...attempts].filter(
      ([, a]) => a.submissionStarted && a.error && a.sealed && !a.cancelled && a.expires > now(),
    );
    if (pending.length === 0) {
      return;
    }
    const { link } = await readOwnerApprovalContext(client);
    for (const [id, a] of pending) {
      const admitted = a.start.member_account_id
        ? link.members
            ?.find((m) => m.accountId === a.start.member_account_id)
            ?.devices?.some((d) => d.peerKey === a.start.peer_key)
        : link.ownerDevices?.some((d) => d.devicePub === a.start.device_pub);
      if (admitted && attempts.get(id) === a && !a.cancelled && a.expires > now() && !held) {
        await send(a, "sealed", a.sealed!);
        drop(id, true);
      }
    }
  };
  const transient = (failure: unknown) =>
    failure instanceof GatewayProtocolRequestTimeoutError ||
    (failure instanceof GatewayRequestError
      ? failure.gatewayCode === "UNAVAILABLE" && failure.retryable
      : !client.connected);
  const pause = async (ms: number) => {
    const early = new AbortController();
    wake = () => early.abort();
    await sleepWithAbort(ms, AbortSignal.any([abort.signal, early.signal])).catch(() => {});
    wake = undefined;
  };
  const poll = async () => {
    if (polling) {
      wake?.();
      return;
    }
    polling = true;
    try {
      let delay = RETRY_MIN_MS;
      while (!abort.signal.aborted) {
        if (held) {
          await pause(RETRY_MAX_MS);
          continue;
        }
        try {
          if (!mail) {
            mail = await createDeviceMail(() => client, abort.signal);
            publish();
          }
          const received = await mail.call<ReceiveMailResponse>("receive", undefined, cursor);
          delay = RETRY_MIN_MS;
          if (error) {
            error = null;
            publish();
          }
          for (const [id, a] of attempts) {
            if (a.expires <= now()) {
              expire(id);
            }
          }
          for (const message of received.messages) {
            await receive(message);
          }
          if (received.cursor) {
            cursor = received.cursor;
          }
          await finishAdmitted();
        } catch (failure) {
          if (abort.signal.aborted || (!held && !transient(failure))) {
            throw failure;
          }
          failed(failure);
          await pause(delay);
          delay = Math.min(delay * 2, RETRY_MAX_MS);
        }
      }
    } finally {
      polling = false;
    }
  };
  const failed = (failure: unknown) => {
    if (!abort.signal.aborted) {
      error = failure instanceof Error ? failure.message : String(failure);
      publish();
    }
  };
  const run = async () => {
    const { link } = await readOwnerApprovalContext(client);
    abort.signal.throwIfAborted();
    hostname = link.hostname;
    if (!navigator.locks || !link.clawId) {
      throw new Error("This browser needs Web Locks to coordinate owner approval across tabs.");
    }
    await navigator.locks.request(
      `openclaw-id-approval:${link.clawId}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) {
          throw new Error(
            "Another tab is listening for owner approval. Use that tab, or close it and Retry here.",
          );
        }
        ownsLock = true;
        void poll().catch(failed);
        await lifetime.promise;
      },
    );
  };

  return {
    read(): OwnerApprovalState {
      return {
        ready: Boolean(mail),
        error,
        hostname,
        requests: [
          ...expiredRequests.values(),
          ...[...attempts].map(([id, a]) => projectRequest(id, a)),
        ],
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      if (!started) {
        started = true;
        void run().catch(failed);
      }
    },
    suspend() {
      held = true;
    },
    resume(next: GatewayBrowserClient) {
      client = next;
      held = false;
      wake?.();
      this.retry();
    },
    retry() {
      if (error && !abort.signal.aborted) {
        error = null;
        publish();
        if (ownsLock) {
          void poll().catch(failed);
        } else {
          void run().catch(failed);
        }
      }
    },
    stop() {
      abort.abort();
      lifetime.resolve();
      expiredRequests.clear();
      for (const id of attempts.keys()) {
        drop(id, true);
      }
      listeners.clear();
    },
    async decide(
      id: string,
      approve: boolean,
      expiresAt: number | null = null,
      comparedCode?: string,
    ) {
      const a = attempts.get(id);
      if (!a || a.busy) {
        return null;
      }
      if (a.expires <= now()) {
        expire(id);
        return null;
      }
      const requireLive = () => {
        abort.signal.throwIfAborted();
        if (held) {
          throw new Error(reconnecting);
        }
        if (attempts.get(id) !== a || a.cancelled || a.expires <= now()) {
          throw new Error(expiredRequest);
        }
      };
      a.busy = true;
      a.error = undefined;
      publish();
      try {
        requireLive();
        if (!approve) {
          drop(id, true);
          try {
            await send(a, "abort", { reason: "sas_mismatch" });
          } finally {
            if (a.start.member_account_id) {
              await mail!
                .call("send", {
                  to: "gateway",
                  payload: {
                    kind: "member_browser_request",
                    action: "cancel",
                    request_id: id,
                    member_account_id: a.start.member_account_id,
                    label: a.start.label,
                    expires_at: a.expires,
                  },
                })
                .catch(() => {
                  console.warn(
                    "The denied browser's Inbox notice could not be retired; it will expire.",
                  );
                });
            }
          }
          return null;
        }
        if (!a.code || !a.secret || !a.transcript) {
          throw new Error("Wait for the matching number on both screens.");
        }
        if (a.member && comparedCode !== a.code) {
          throw new Error("Enter the six-digit code the member reads to you.");
        }
        const ctx = await readOwnerApprovalContext(client);
        if (
          a.start.member_account_id &&
          !ctx.link.members?.some((m) => m.accountId === a.start.member_account_id)
        ) {
          throw new Error("This browser request is no longer available.");
        }
        const own = ctx.link.ownerDevices?.find(
          (d) => d.devicePub === formatEd25519PublicKey(mail!.signer.publicKey),
        );
        if (
          !own ||
          !own.cert.body.caps.includes(a.member ? "manage_members" : "approve_device") ||
          ctx.link.clawId !== mail!.clawId ||
          !ctx.binding
        ) {
          throw new Error("This browser is no longer an active owner device.");
        }
        const cert = a.member
          ? null
          : await signStatement(
              "OwnerDeviceCert",
              ownerDeviceCertBody({
                // SAFETY: checked by isEd25519PublicKey when the start message was accepted.
                device_pub: a.start.device_pub as `ed25519:${string}`,
                // SAFETY: checked by isIrohEndpointKey when the start message was accepted.
                peer_keys: [a.start.peer_key as `iroh:${string}`],
                label: a.start.label,
                caps: own.cert.body.caps,
                now: now(),
                expires_at: expiresAt,
              }),
              mail!.signer,
            );
        const statement = await signStatement(
          "MembershipChange",
          {
            claw_id: mail!.clawId,
            seq: ctx.link.seq! + 1,
            target: a.start.member_account_id
              ? {
                  op: "add_member_device",
                  account_id: a.start.member_account_id,
                  // SAFETY: startAttempt validates the two key formats.
                  peer_key: a.start.peer_key as `iroh:${string}`,
                  // SAFETY: startAttempt validates the two key formats.
                  device_pub: a.start.device_pub as `ed25519:${string}`,
                  label: a.start.label,
                }
              : {
                  op: "add_owner_device",
                  cert: cert!,
                  ...(a.start.node
                    ? {
                        node: {
                          // SAFETY: checked by isIrohEndpointKey when the start message was accepted.
                          peer_key: a.start.node.peer_key as `iroh:${string}`,
                          label: a.start.label,
                          description: a.start.node.description,
                        },
                      }
                    : {}),
                },
            issued_at: now(),
          },
          mail!.signer,
        );
        const handoff: JsonValue = {
          root_pub: ctx.link.rootPub,
          binding: ctx.binding,
          cert,
        };
        a.sealed = await sealHandoff(a.secret, a.transcript, handoff);
        requireLive();
        a.submissionStarted = true;
        await client.request(
          "openclawId.authority",
          { action: "submit", statement },
          { signal: abort.signal, retainSentResultOnAbort: true },
        );
        requireLive();
        await send(a, "sealed", a.sealed);
        drop(id, true);
      } catch (failure) {
        const detail = failure instanceof Error ? failure.message : String(failure);
        a.error = a.submissionStarted
          ? a.member
            ? `${detail} Check the member’s devices in Access: if this browser was admitted, remove it before starting a new request.`
            : `${detail} Check Signed-in devices: if this browser was admitted, revoke it before starting a new request.`
          : detail;
        a.busy = Boolean(a.submissionStarted);
        publish();
        return { error: failure, uncertain: Boolean(a.submissionStarted), member: a.member };
      }
      return null;
    },
  };
}

export type OwnerApproval = ReturnType<typeof createOwnerApproval>;
