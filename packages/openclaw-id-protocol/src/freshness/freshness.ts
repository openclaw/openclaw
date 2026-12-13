import type { Ed25519PublicKey } from "../keys.js";
import type { ProtocolVersions, ServerBindingBody } from "../statements/types.js";
import { parseStatement } from "../statements/validate.js";
import { verifyMembershipSnapshot } from "../statements/verify.js";

export const SNAPSHOT_MAX_AGE_SECONDS = 3 * 3600;
export const SNAPSHOT_REPUBLISH_SECONDS = 3600;
export const SNAPSHOT_CLOCK_SKEW_SECONDS = 300;

export type FreshnessPolicy = "enforce" | "report";

export type SnapshotOrder = { seq: number; issued_at: number };

export function isOlderSnapshot(a: SnapshotOrder, b: SnapshotOrder): boolean {
  return a.seq < b.seq || (a.seq === b.seq && a.issued_at < b.issued_at);
}

export type FreshnessState = {
  claw_id: string;
  /**
   * High-water facts: the newest (seq, issued_at) among verified snapshots signed by `k_gw`,
   * and the highest binding_seq of an R-signed binding verified with one. This unsigned marker
   * only refuses replays/retired bindings; it never supplies membership or protocols for
   * authorization. Only a snapshot verified under a higher binding moves the order to another
   * key. A marker without `k_gw` (stored before per-key order) counts as the current K_gw's;
   * load such markers through {@link clampFreshnessState}.
   */
  snapshot: { seq: number; issued_at: number; binding_seq: number; k_gw?: Ed25519PublicKey } | null;
};

export type FreshnessEvidence = { snapshot: unknown };

export type FreshnessGap =
  | "snapshot_missing"
  | "snapshot_invalid"
  | "snapshot_stale"
  | "snapshot_future"
  | "snapshot_replayed"
  | "snapshot_lagging";

/** Refusal codes of {@link assessFreshness}. */
export type FreshnessRefusal = "stale_binding" | "snapshot_ahead" | "freshness_unavailable";

/** Outcome of {@link assessFreshness}. */
export type FreshnessAssessment = {
  state: FreshnessState;
  verdict:
    | { ok: true; fresh: true; snapshotAge: number; protocols: ProtocolVersions }
    | { ok: true; fresh: false; gap: FreshnessGap }
    | { ok: false; code: FreshnessRefusal; detail: string };
};

export type FreshnessContext = {
  binding: ServerBindingBody;
  stored: FreshnessState | null;
  now: number;
  policy: FreshnessPolicy;
};

export async function assessFreshness(
  evidence: FreshnessEvidence,
  ctx: FreshnessContext,
): Promise<FreshnessAssessment> {
  const { binding, now } = ctx;
  const base = ctx.stored?.claw_id === binding.claw_id ? ctx.stored : null;
  const served = evidence.snapshot !== null && evidence.snapshot !== undefined;
  const snapshot = served ? await verifiedSnapshot(evidence.snapshot, binding) : null;
  if (snapshot && snapshot.binding_seq > binding.binding_seq) {
    return {
      state: base ?? { claw_id: binding.claw_id, snapshot: null },
      verdict: {
        ok: false,
        code: "snapshot_ahead",
        detail: `the snapshot names binding_seq ${snapshot.binding_seq}, Discovery served ${binding.binding_seq}`,
      },
    };
  }
  const storable =
    snapshot && snapshot.issued_at <= now + SNAPSHOT_CLOCK_SKEW_SECONDS ? snapshot : null;
  const state = mergeFreshnessState(base, {
    claw_id: binding.claw_id,
    snapshot: storable
      ? {
          seq: storable.seq,
          issued_at: storable.issued_at,
          binding_seq: binding.binding_seq,
          k_gw: binding.k_gw,
        }
      : null,
  });
  const result = { state };
  const highest = base?.snapshot?.binding_seq ?? 0;
  if (highest > binding.binding_seq) {
    return {
      ...result,
      verdict: {
        ok: false,
        code: "stale_binding",
        detail: `binding_seq ${highest} was verified before, Discovery served ${binding.binding_seq}`,
      },
    };
  }
  const gap =
    served && !snapshot
      ? "snapshot_invalid"
      : freshnessGap(snapshot, base?.snapshot ?? null, binding, now);
  if (gap === null) {
    return {
      ...result,
      verdict: {
        ok: true,
        fresh: true,
        snapshotAge: now - snapshot!.issued_at,
        protocols: snapshot!.protocols,
      },
    };
  }
  if (ctx.policy === "enforce") {
    return { ...result, verdict: { ok: false, code: "freshness_unavailable", detail: gap } };
  }
  return { ...result, verdict: { ok: true, fresh: false, gap } };
}

type SnapshotFacts = {
  seq: number;
  issued_at: number;
  binding_seq: number;
  protocols: ProtocolVersions;
};

async function verifiedSnapshot(
  raw: unknown,
  binding: ServerBindingBody,
): Promise<SnapshotFacts | null> {
  const parsed = parseStatement(raw, "MembershipSnapshot");
  if (!parsed.ok) {
    return null;
  }
  const verified = await verifyMembershipSnapshot(parsed.statement, binding);
  if (!verified.ok) {
    return null;
  }
  const { seq, issued_at, binding_seq, protocols } = parsed.statement.body;
  return { seq, issued_at, binding_seq, protocols };
}

function freshnessGap(
  snapshot: SnapshotFacts | null,
  seen: FreshnessState["snapshot"],
  binding: ServerBindingBody,
  now: number,
): FreshnessGap | null {
  if (!snapshot) {
    return "snapshot_missing";
  }
  if (snapshot.issued_at > now + SNAPSHOT_CLOCK_SKEW_SECONDS) {
    return "snapshot_future";
  }
  if (snapshot.issued_at < now - SNAPSHOT_MAX_AGE_SECONDS) {
    return "snapshot_stale";
  }
  if (seen && (seen.k_gw ?? binding.k_gw) === binding.k_gw && isOlderSnapshot(snapshot, seen)) {
    return "snapshot_replayed";
  }
  if (snapshot.binding_seq < binding.binding_seq) {
    return "snapshot_lagging";
  }
  return null;
}

export function mergeFreshnessState(
  current: FreshnessState | null | undefined,
  candidate: FreshnessState,
): FreshnessState {
  const before = current?.claw_id === candidate.claw_id ? current.snapshot : null;
  const next = candidate.snapshot;
  if (!before) {
    return candidate;
  }
  if (!next) {
    return { claw_id: candidate.claw_id, snapshot: before };
  }
  const sameKey = (before.k_gw ?? next.k_gw) === next.k_gw;
  const newest = sameKey
    ? isOlderSnapshot(before, next)
      ? next
      : before
    : next.binding_seq > before.binding_seq
      ? next
      : before;
  const k_gw = sameKey ? (next.k_gw ?? before.k_gw) : newest.k_gw;
  return {
    claw_id: candidate.claw_id,
    snapshot: {
      seq: newest.seq,
      issued_at: newest.issued_at,
      binding_seq: Math.max(before.binding_seq, next.binding_seq),
      ...(k_gw ? { k_gw } : {}),
    },
  };
}

export function clampFreshnessState<T extends FreshnessState | null | undefined>(
  state: T,
  verifiedBindingSeq: number,
): T {
  if (!state?.snapshot || state.snapshot.k_gw !== undefined) {
    return state;
  }
  const binding_seq = Math.min(state.snapshot.binding_seq, verifiedBindingSeq);
  return { ...state, snapshot: { seq: 0, issued_at: 0, binding_seq } };
}
