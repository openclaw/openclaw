import { isSubagentSpawnDepthAllowed } from "../config/agent-limits.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";

export type ChildAdmissionCap =
  | "subagents.maxSpawnDepth"
  | "subagents.maxChildrenPerAgent"
  | "tools.swarm.maxChildrenPerGroup"
  | "tools.swarm.maxTotalPerGroup";

type ChildAdmissionResult =
  | { ok: true }
  | { ok: false; governingCap: ChildAdmissionCap; error: string };

type ChildAdmissionParams = {
  callerDepth: number;
  maxSpawnDepth: number;
  activeChildren: number;
  maxActiveChildren: number;
} & ({ collect: false } | { collect: true; totalChildren: number; maxTotalChildren: number });

const pendingChildAdmissions = resolveGlobalMap<string, Map<string | symbol, number>>(
  Symbol.for("openclaw.pendingChildAdmissions"),
  "close-only",
);

type ReservableChildAdmission = { ok: true } | { ok: false };

type ChildAdmissionReservation<TAdmission extends ReservableChildAdmission> =
  | Extract<TAdmission, { ok: false }>
  | (Extract<TAdmission, { ok: true }> & { release: () => void });

type ChildAdmissionReservationParams<TAdmission extends ReservableChildAdmission> = {
  controllerSessionKey: string;
  reservationKey?: string;
  resolveAdmission: (
    pendingChildren: number,
    pendingReservationKeys: ReadonlySet<string>,
  ) => TAdmission;
};

export function reserveChildAdmissionSlot<TAdmission extends ReservableChildAdmission>(
  params: ChildAdmissionReservationParams<TAdmission>,
): ChildAdmissionReservation<TAdmission>;
export function reserveChildAdmissionSlot(
  params: ChildAdmissionReservationParams<ReservableChildAdmission>,
): ChildAdmissionReservation<ReservableChildAdmission> {
  const pending = pendingChildAdmissions.get(params.controllerSessionKey) ?? new Map();
  const pendingReservationKeys = new Set(
    [...pending.keys()].filter((key): key is string => typeof key === "string"),
  );
  const pendingChildren = [...pending.values()].reduce((total, count) => total + count, 0);
  const admission = params.resolveAdmission(pendingChildren, pendingReservationKeys);
  if (!admission.ok) {
    return admission;
  }
  const reservation = params.reservationKey ?? Symbol("pending child admission");
  pending.set(reservation, (pending.get(reservation) ?? 0) + 1);
  pendingChildAdmissions.set(params.controllerSessionKey, pending);
  let released = false;
  return {
    ...admission,
    release() {
      if (released) {
        return;
      }
      released = true;
      const remaining = (pending.get(reservation) ?? 1) - 1;
      if (remaining > 0) {
        pending.set(reservation, remaining);
      } else {
        pending.delete(reservation);
      }
      if (
        pending.size === 0 &&
        pendingChildAdmissions.get(params.controllerSessionKey) === pending
      ) {
        pendingChildAdmissions.delete(params.controllerSessionKey);
      }
    },
  };
}

const rejectChildAdmission = (
  governingCap: ChildAdmissionCap,
  error: string,
): ChildAdmissionResult => ({ ok: false, governingCap, error });

export function resolveChildAdmission(params: ChildAdmissionParams): ChildAdmissionResult {
  if (!isSubagentSpawnDepthAllowed(params.callerDepth, params.maxSpawnDepth)) {
    return rejectChildAdmission(
      "subagents.maxSpawnDepth",
      `sessions_spawn is not allowed at this depth (current depth: ${params.callerDepth}, max: ${params.maxSpawnDepth}; agents.defaults.subagents.maxSpawnDepth).`,
    );
  }
  if (params.collect && params.totalChildren >= params.maxTotalChildren) {
    return rejectChildAdmission(
      "tools.swarm.maxTotalPerGroup",
      `sessions_spawn reached tools.swarm.maxTotalPerGroup (${params.totalChildren}/${params.maxTotalChildren}).`,
    );
  }
  if (params.activeChildren < params.maxActiveChildren) {
    return { ok: true };
  }
  return params.collect
    ? rejectChildAdmission(
        "tools.swarm.maxChildrenPerGroup",
        `sessions_spawn reached tools.swarm.maxChildrenPerGroup (${params.activeChildren}/${params.maxActiveChildren}).`,
      )
    : rejectChildAdmission(
        "subagents.maxChildrenPerAgent",
        `sessions_spawn has reached max active children for this session (${params.activeChildren}/${params.maxActiveChildren}; agents.defaults.subagents.maxChildrenPerAgent).`,
      );
}
