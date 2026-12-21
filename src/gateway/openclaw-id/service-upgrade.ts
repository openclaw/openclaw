import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import { OpenClawIdSetupError } from "./authority-result.js";
import type { OpenClawIdAuthority } from "./authority.js";
import { emptyRecord, remotePaused, type StoredClaw } from "./claw-store.js";
import { advance } from "./client-recovery-operations.js";
import type { ClientTrust, ResetScheduler } from "./client-trust.js";
import { createLiveAuthority } from "./live-authority.js";
import { freshMemberGrant, requireRole } from "./live-membership.js";
import { createProductionAuthority } from "./production-authority.js";
import type { OpenClawIdEffects } from "./service.js";
import {
  formerPeople,
  quiescePredecessor,
  retirePredecessor,
  upgradeImpact,
} from "./upgrade-retirement.js";
import { prepareSwitch, resolveSwitch, type SwitchAttempt } from "./upgrade-switch.js";

async function eligibleMembers(record: StoredClaw, owner: OpenClawIdAuthority) {
  if (!record.authority || !record.discovery.owner_account_id) {
    return [];
  }
  const rows = formerPeople(record).members.filter(
    (row) => row.accountId !== record.discovery.owner_account_id,
  );
  if (!rows.length) {
    return [];
  }
  const profiles = await owner.memberProfiles(rows.map((row) => row.accountId));
  const members = rows.flatMap((row) => {
    const profile = profiles[row.accountId];
    if (!profile?.effectiveRole && record.member_profile_roles?.[row.accountId]) {
      return [];
    }
    return {
      accountId: row.accountId,
      label: profile?.displayName || row.label,
      role: profile?.effectiveRole ?? row.role,
    };
  });
  const allowed = new Set<string>();
  for (const role of new Set(members.map((row) => row.role))) {
    try {
      await requireRole(role);
      allowed.add(role);
    } catch {
      continue;
    }
  }
  return members.filter((row) => allowed.has(row.role));
}

function registeredOwner(record: StoredClaw | undefined) {
  return record?.binding &&
    record.discovery.published_binding_seq === record.binding.body.binding_seq
    ? record.discovery.owner_account_id
    : null;
}

export async function describeProtocol(
  record: StoredClaw | undefined,
  offered: "v1" | "v2",
  scheduler: ResetScheduler | undefined,
  localAdmin?: OpenClawIdAuthority,
  hold?: string,
) {
  const active: "v1" | "v2" | null = record?.client_trust ? "v2" : record?.authority ? "v1" : null;
  const pending = Boolean(record?.pending_unlinks?.length);
  const blocked = pending
    ? "Finish pending unlinks before upgrading remote access."
    : !registeredOwner(record)
      ? "Finish v1 registration with Discovery before upgrading remote access."
      : undefined;
  const state = record?.upgrade?.state ?? (blocked ? "failed" : "available");
  const upgrade =
    record?.authority && record.hostname && (offered === "v2" || record.upgrade)
      ? {
          state,
          hostname: record.hostname,
          impact: await upgradeImpact(record, scheduler),
          ...(localAdmin &&
          (state === "available" || state === "preparing" || state === "confirmed")
            ? { members: await eligibleMembers(record, localAdmin) }
            : {}),
          ...(localAdmin &&
          hold &&
          (state === "available" || state === "switching" || state === "retiring")
            ? { reason: hold }
            : {}),
          ...(state === "failed"
            ? {
                reason:
                  blocked ??
                  "Discovery retired this address without confirming this upgrade. Remote access remains off.",
              }
            : {}),
        }
      : null;
  return { protocol: { active, offered }, upgrade };
}

export async function stageUpgrade(params: {
  owner: OpenClawIdAuthority;
  config: GatewayOpenClawIdConfig;
  stateDir: string;
  current: () => boolean;
  scheduler: () => ResetScheduler | undefined;
  effects: () => Promise<OpenClawIdEffects> | undefined;
  setHold: (reason: string | undefined) => void;
  switchNow: () => Promise<boolean>;
  discard: () => Promise<void>;
}) {
  const { owner, config, stateDir, current } = params;
  const original = owner.current();
  const ownerAccountId = registeredOwner(original);
  if (
    !original?.authority ||
    !original.hostname ||
    !ownerAccountId ||
    !config.discoveryUrl ||
    remotePaused(original)
  ) {
    return null;
  }
  const audience = new URL(config.discoveryUrl).origin;
  const check = () => {
    const record = owner.current();
    if (
      !current() ||
      !record?.authority ||
      record.pending_unlinks?.length ||
      record.claw_id !== original.claw_id ||
      record.hostname !== original.hostname ||
      registeredOwner(record) !== ownerAccountId ||
      remotePaused(record)
    ) {
      throw new Error("OpenClaw ID upgrade target changed");
    }
    return record;
  };
  const selectMembers = async (ids: string[]) => {
    const record = check();
    if (!ids.length) {
      return [];
    }
    const eligible = new Map(
      (await eligibleMembers(record, owner)).map((row) => [row.accountId, row.role]),
    );
    if (new Set(ids).size !== ids.length) {
      throw new OpenClawIdSetupError("upgrade_members_changed");
    }
    return ids.map((accountId) => {
      const role = eligible.get(accountId);
      if (!role) {
        throw new OpenClawIdSetupError("upgrade_members_changed");
      }
      return { accountId, role };
    });
  };
  const production = createProductionAuthority(config, stateDir, undefined, {
    hostname: original.hostname,
    accountId: ownerAccountId,
    async prepare(guard) {
      params.setHold(undefined);
      if (new URL(audience).protocol !== "https:") {
        throw new OpenClawIdSetupError("upgrade_requires_https");
      }
      const record = check();
      await owner.transitionUpgrade(record, { ...record, upgrade: { state: "preparing" } }, () => {
        check();
        guard();
      });
    },
    async cancel(guard) {
      const record = check();
      if (record.upgrade) {
        await discardAttempt(owner, record, guard);
      }
    },
    selectMembers,
    async commit(successor, code, expiresAtMs, reinvite, guard) {
      try {
        const record = check();
        if (record.upgrade?.state !== "preparing") {
          return false;
        }
        const assertCurrent = () => {
          check();
          guard();
        };
        await owner.transitionUpgrade(
          record,
          { ...record, upgrade: { state: "confirmed" } },
          assertCurrent,
        );
        const confirmed = check();
        const change = await prepareSwitch(
          confirmed,
          successor,
          code,
          expiresAtMs,
          audience,
          stateDir,
        );
        const scheduler = params.scheduler();
        const lineage = {
          clawId: confirmed.claw_id,
          rootPub: confirmed.authority!.anchor.root_pub,
        };
        const storeKey = await scheduler?.prepareStoreKey?.();
        const inventory = scheduler?.openClawIdResetImpact?.(lineage);
        if (
          !storeKey ||
          !inventory ||
          !scheduler?.suspendOpenClawIdJobs ||
          !scheduler.stopOpenClawIdRuns
        ) {
          throw new OpenClawIdSetupError("upgrade_inventory_unavailable");
        }
        const work = await quiescePredecessor(
          confirmed,
          scheduler,
          await params.effects(),
          assertCurrent,
        );
        if (work.blocked) {
          params.setHold(work.blocked);
          throw new OpenClawIdSetupError("upgrade_work_unconfirmed");
        }
        if (reinvite.length) {
          const latest = await selectMembers(reinvite.map((member) => member.accountId));
          if (latest.some((member, i) => member.role !== reinvite[i]?.role)) {
            throw new OpenClawIdSetupError("upgrade_members_changed");
          }
        }
        await owner.transitionUpgrade(
          confirmed,
          {
            ...confirmed,
            upgrade: {
              state: "switching",
              change,
              storeKey,
              ...(reinvite.length ? { reinvite } : {}),
            },
          },
          () => {
            assertCurrent();
            const currentScheduler = params.scheduler();
            const jobs = currentScheduler?.openClawIdResetImpact?.(lineage);
            if (
              currentScheduler?.getStoreKey?.() !== storeKey ||
              inventory.enabled !== jobs?.enabled ||
              inventory.disabled !== jobs.disabled
            ) {
              throw new OpenClawIdSetupError("upgrade_inventory_unavailable");
            }
          },
        );
        params.setHold(work.runs);
      } catch (error) {
        const record = owner.current();
        if (current() && record?.upgrade && !remotePaused(record)) {
          await discardAttempt(owner, record, () => {
            check();
          });
        }
        await params.discard();
        throw error;
      }
      return params.switchNow();
    },
  });
  const staged = await createLiveAuthority(
    production.inputs,
    stateDir,
    current,
    async () => {},
    () => undefined,
  );
  await production.start(staged);
  return {
    setup: production.setup,
    stop: async () => {
      staged.api.reset.stop();
      await staged.api.registration.stop();
    },
  };
}

export async function discardAttempt(
  owner: OpenClawIdAuthority,
  record: StoredClaw,
  guard: () => void,
) {
  const { upgrade: _upgrade, ...rest } = record;
  await owner.transitionUpgrade(record, rest, guard);
}

export async function advanceUpgrade(
  owner: OpenClawIdAuthority,
  attempt: SwitchAttempt,
  signal: AbortSignal,
  stateDir: string,
  scheduler: ResetScheduler | undefined,
  effects: () => Promise<OpenClawIdEffects> | undefined,
) {
  const guard = () => signal.throwIfAborted();
  guard();
  let record = owner.current();
  const stage = record?.upgrade;
  if (!record || !stage || !("change" in stage) || stage.state === "failed") {
    return "closed";
  }
  const change = stage.change;
  if (stage.state === "switching") {
    const state = await resolveSwitch(change, attempt, signal, stateDir);
    if (state === "switching") {
      return { hold: undefined };
    }
    if (state === "available") {
      await discardAttempt(owner, record, guard);
      return "v1";
    }
    await owner.transitionUpgrade(
      record,
      {
        ...record,
        upgrade: { ...stage, state },
        ...(state === "retiring" ? { formerPeople: formerPeople(record) } : {}),
      },
      guard,
    );
    if (state === "failed") {
      return "closed";
    }
    record = owner.current();
  }
  const trust = change.successor;
  const accepted = trust.delivery?.pending?.target;
  if (
    !record?.formerPeople ||
    !accepted ||
    !trust.publicBinding ||
    record.hostname !== trust.publicBinding.hostname ||
    accepted.checkpoint.bindingDigest !== trust.binding.bindingDigest
  ) {
    throw new Error("Incomplete OpenClaw ID successor");
  }
  const ownerTrust: ClientTrust = {
    ...trust,
    previousGrantDigest: accepted.checkpoint.grantDigest,
    delivery: { accepted, pending: null },
  };
  const grants = await Promise.all(
    (stage.reinvite ?? []).map(({ accountId, role }) =>
      freshMemberGrant(ownerTrust.binding, accountId, role),
    ),
  );
  const active = grants.length
    ? await advance(ownerTrust, ownerTrust.binding, [...ownerTrust.subjects, ...grants])
    : ownerTrust;
  const hold = await retirePredecessor(record, scheduler, await effects(), guard, stage.storeKey);
  if (hold) {
    return { hold };
  }
  await owner.transitionUpgrade(
    record,
    {
      ...emptyRecord(trust.binding.clawId),
      hostname: record.hostname,
      upgradedEndpoint: true,
      formerPeople: record.formerPeople,
      ...(grants.length ? { member_profile_roles: record.member_profile_roles } : {}),
      client_trust: active,
    },
    guard,
  );
  return "v2";
}
