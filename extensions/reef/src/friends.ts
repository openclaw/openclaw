import { createAsyncLock } from "openclaw/plugin-sdk/async-lock-runtime";
import { fingerprint } from "../protocol/index.js";
import { normalizeReefTarget } from "./config-schema.js";
import type { ReefAutonomy, ReefPeerTrust } from "./friend-types.js";
import type { ReefTransportClient } from "./transport.js";
import { ReefRelayError } from "./transport.js";
import type { ReefTrustStore } from "./trust-store.js";
import type { RelayFriend } from "./types.js";

type PairingChallenge = (params: {
  peer: string;
  fingerprint: string;
  code: string;
  approvalToken: string;
}) => Promise<void>;

type ReefPairingApprovals = {
  list(): Promise<string[]>;
  remove(peer: string): Promise<boolean>;
};

type ListedReefFriend = RelayFriend & {
  fingerprint: string;
  canChat: boolean;
  autonomy?: ReefAutonomy;
};

type ReefPairingApproval = {
  entry: string;
  trustRevision: number;
};

function keysChanged(local: ReefPeerTrust, remote: RelayFriend): boolean {
  return (
    local.keyEpoch !== remote.key_epoch ||
    local.ed25519PublicKey !== remote.ed25519_pub ||
    local.x25519PublicKey !== remote.x25519_pub
  );
}

export class ReefFriendManager {
  readonly #withMutationLock = createAsyncLock();

  constructor(
    readonly transport: ReefTransportClient,
    readonly trust: ReefTrustStore,
    readonly pairing: ReefPairingApprovals,
    private readonly authoritySignal?: AbortSignal,
  ) {}

  mintCode(assertOwnerCurrent?: () => void) {
    return this.#serialize((signal) => {
      assertOwnerCurrent?.();
      return this.transport.mintFriendCode(signal);
    });
  }

  request(
    peer: string,
    code?: string | { invite: string },
    assertOwnerCurrent?: () => void,
  ): Promise<{ status: string }> {
    return this.#serialize(async (signal) => {
      const normalized = normalizeReefTarget(peer);
      if (!normalized) {
        throw new Error(`Invalid Reef peer handle: ${peer}`);
      }
      assertOwnerCurrent?.();
      const settlement = await this.trust.beginRequest(normalized, Date.now(), assertOwnerCurrent);
      try {
        let dispatched = false;
        let result: { status: string };
        try {
          signal?.throwIfAborted();
          assertOwnerCurrent?.();
          dispatched = true;
          result = await this.transport.requestFriend(normalized, code, signal);
        } catch (error) {
          const definitiveRejection =
            error instanceof ReefRelayError &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 409;
          if (!dispatched || definitiveRejection) {
            await settlement.remove();
          } else if ((await settlement.status()) === "revoked") {
            try {
              await this.transport.removeFriend(normalized);
            } catch (cleanupError) {
              throw new AggregateError(
                [error, cleanupError],
                `Reef friend request to @${normalized} failed after concurrent revocation`,
                { cause: cleanupError },
              );
            }
          }
          throw error;
        }
        if ((await settlement.status()) === "revoked") {
          await this.transport.removeFriend(normalized);
          throw new Error(`Reef friend request to @${normalized} was concurrently revoked`);
        }
        return result;
      } finally {
        settlement.close();
      }
    });
  }

  decline(approval: string, assertOwnerCurrent: () => void): Promise<boolean> {
    return this.#serialize(async (signal) => {
      const request = this.trust.parsePairingApproval(approval);
      if (!request) {
        return false;
      }
      const { friendships } = await this.transport.listFriends(signal);
      const friend = friendships.find((item) => item.peer === request.peer);
      if (!friend || friend.status === "blocked") {
        return true;
      }
      if (
        !(await this.trust.matchesPairingApproval(approval, friend)) ||
        (await this.pairing.list()).includes(approval)
      ) {
        return false;
      }
      assertOwnerCurrent();
      if (friend.status === "pending") {
        if (friend.initiated_by !== request.peer) {
          return false;
        }
        await this.transport.respondFriend(friend, false, signal);
      } else {
        await this.transport.removeFriend(request.peer, signal);
        await this.trust.remove(request.peer);
      }
      return true;
    });
  }

  remove(peer: string, assertOwnerCurrent?: () => void): Promise<void> {
    return this.#serialize(async () => {
      const normalized = normalizeReefTarget(peer);
      if (!normalized) {
        throw new Error(`Invalid Reef peer handle: ${peer}`);
      }
      assertOwnerCurrent?.();
      const refence = await this.trust.beginRemoval(normalized, assertOwnerCurrent);
      const results = await Promise.allSettled([
        this.#removePairingApprovalsForPeer(normalized),
        this.#removeRelayAndRefence(normalized, refence),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected"
          ? [
              result.reason instanceof Error
                ? result.reason
                : new Error("Reef friendship removal failed", { cause: result.reason }),
            ]
          : [],
      );
      if (failures.length === 1) {
        throw failures[0]!;
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Reef friendship removal failed");
      }
    });
  }

  setAutonomy(
    peer: string,
    autonomy: ReefAutonomy,
    assertOwnerCurrent?: () => void,
  ): Promise<void> {
    return this.#serialize(async () => {
      assertOwnerCurrent?.();
      await this.trust.setAutonomy(peer, autonomy, assertOwnerCurrent);
    });
  }

  async list(): Promise<ListedReefFriend[]> {
    const signal = this.authoritySignal;
    signal?.throwIfAborted();
    const local = new Map((await this.trust.list()).map((entry) => [entry.peer, entry.trust]));
    const { friendships } = await this.transport.listFriends(signal);
    signal?.throwIfAborted();
    const listed: ListedReefFriend[] = [];
    for (const friend of friendships) {
      const trust = local.get(friend.peer);
      listed.push({
        ...friend,
        fingerprint: fingerprint(friend.ed25519_pub, friend.x25519_pub),
        canChat: Boolean(
          friend.status === "active" &&
          trust &&
          !trust.safetyNumberChanged &&
          !keysChanged(trust, friend),
        ),
        ...(trust ? { autonomy: trust.autonomy } : {}),
      });
    }
    return listed;
  }

  reconcile(lifecycleSignal?: AbortSignal, issue?: PairingChallenge): Promise<string[]> {
    return this.#serialize(async (signal) => {
      const { friendships } = await this.transport.listFriends(signal);
      signal?.throwIfAborted();
      const entries = new Set(await this.pairing.list());
      const remove = async (entry: string) => {
        const removed = await this.pairing.remove(entry);
        entries.delete(entry);
        return removed;
      };
      const loadApprovals = async (friends: RelayFriend[]) => {
        const relayPeers = new Map(friends.map((friend) => [friend.peer, friend]));
        const approvals = new Map<string, ReefPairingApproval>();
        for (const entry of entries) {
          const parsed = this.trust.parsePairingApproval(entry);
          if (!parsed) {
            await remove(entry);
            continue;
          }
          const remote = relayPeers.get(parsed.peer);
          if (
            !remote ||
            remote.status === "blocked" ||
            !(await this.trust.matchesPairingApproval(entry, remote))
          ) {
            await remove(entry);
            continue;
          }
          approvals.set(parsed.peer, { entry, trustRevision: parsed.trustRevision });
        }
        return approvals;
      };
      const approvals = await loadApprovals(friendships);
      const changed = new Set<string>();

      for (const friend of friendships) {
        signal?.throwIfAborted();
        if (friend.status === "blocked") {
          continue;
        }
        const snapshot = await this.trust.snapshot(friend.peer);
        const local = snapshot.trust;
        const loadedApproval = approvals.get(friend.peer);
        const approval =
          loadedApproval?.trustRevision === snapshot.revision ? loadedApproval : undefined;
        if (loadedApproval && !approval) {
          await remove(loadedApproval.entry);
        }
        const approvalEntry = approval?.entry;
        const approved = approval !== undefined;
        const outboundRequestId = Object.keys(snapshot.outboundRequests ?? {}).toSorted()[0];
        const changedKeys = local ? keysChanged(local, friend) : false;

        if (changedKeys && local && !approved) {
          if (
            !local.safetyNumberChanged &&
            (await this.trust.markSafetyNumberChanged(friend.peer, snapshot.revision))
          ) {
            changed.add(friend.peer);
          }
          continue;
        }

        const selfInitiated =
          friend.status === "active" && !local && outboundRequestId !== undefined;
        const needsPin =
          selfInitiated ||
          (approved &&
            (!local ||
              changedKeys ||
              local.safetyNumberChanged ||
              friend.status === "pending" ||
              friend.status === "reapprove_required"));

        if (!needsPin) {
          if (friend.status === "active" && local && outboundRequestId !== undefined) {
            await this.trust.removeOutboundRequest(friend.peer);
          }
          if (approvalEntry !== undefined && local && !changedKeys && !local.safetyNumberChanged) {
            await remove(approvalEntry);
          }
          continue;
        }

        if (friend.status !== "active" && !approved) {
          continue;
        }

        if (approvalEntry && !(await remove(approvalEntry))) {
          continue;
        }
        signal?.throwIfAborted();

        if (friend.status === "pending" || friend.status === "reapprove_required") {
          await this.transport.respondFriend(friend, true, signal);
          signal?.throwIfAborted();
        }

        const committed = await this.trust.commitPeerTrust(friend, {
          expectedRevision: snapshot.revision,
          ...(selfInitiated && outboundRequestId !== undefined
            ? { expectedOutboundRequestId: outboundRequestId }
            : {}),
        });
        if (committed) {
          changed.add(friend.peer);
          continue;
        }

        const current = await this.trust.snapshot(friend.peer);
        if (
          current.revision > snapshot.revision &&
          !current.trust &&
          Object.keys(current.outboundRequests ?? {}).length === 0
        ) {
          await this.transport.removeFriend(friend.peer);
        }
      }

      if (issue) {
        const { friendships: surfaceFriends } = await this.transport.listFriends(signal);
        signal?.throwIfAborted();
        const surfaceApprovals = await loadApprovals(surfaceFriends);

        for (const friend of surfaceFriends) {
          if (friend.status === "blocked") {
            continue;
          }
          const snapshot = await this.trust.snapshot(friend.peer);
          const approval = surfaceApprovals.get(friend.peer);
          if (approval?.trustRevision === snapshot.revision) {
            continue;
          }
          if (approval) {
            await remove(approval.entry);
          }
          const local = snapshot.trust;
          const changedKeys = local ? keysChanged(local, friend) : false;
          const inboundPending =
            friend.status === "pending" && friend.initiated_by !== this.transport.handle;
          const missingLocalApproval =
            (friend.status === "active" || friend.status === "reapprove_required") &&
            !local &&
            Object.keys(snapshot.outboundRequests ?? {}).length === 0;
          const needsReapproval =
            friend.status === "reapprove_required" ||
            (friend.status === "active" &&
              Boolean(local && (changedKeys || local.safetyNumberChanged)));
          if (!inboundPending && !missingLocalApproval && !needsReapproval) {
            continue;
          }
          signal?.throwIfAborted();
          await issue({
            peer: friend.peer,
            fingerprint: fingerprint(friend.ed25519_pub, friend.x25519_pub),
            code: friend.peer,
            approvalToken: this.trust.createPairingApproval(friend, snapshot.revision),
          });
        }
      }

      return [...changed].toSorted();
    }, lifecycleSignal);
  }

  async #removePairingApprovalsForPeer(peer: string): Promise<void> {
    for (const entry of await this.pairing.list()) {
      const parsed = this.trust.parsePairingApproval(entry);
      if (parsed?.peer === peer || normalizeReefTarget(entry) === peer) {
        await this.pairing.remove(entry);
      }
    }
  }

  async #removeRelayAndRefence(peer: string, refence: () => Promise<void>): Promise<void> {
    await this.transport.removeFriend(peer);
    await refence();
  }

  #serialize<T>(
    operation: (signal?: AbortSignal) => T | Promise<T>,
    lifecycleSignal?: AbortSignal,
  ): Promise<T> {
    const signal =
      lifecycleSignal && this.authoritySignal
        ? AbortSignal.any([lifecycleSignal, this.authoritySignal])
        : (lifecycleSignal ?? this.authoritySignal);
    return this.#withMutationLock(async () => {
      signal?.throwIfAborted();
      const value = await operation(signal);
      signal?.throwIfAborted();
      return value;
    });
  }
}
