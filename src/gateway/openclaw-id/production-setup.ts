import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isMemberRole, MAX_MEMBERS } from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import {
  discoveryErrorCode,
  OpenClawIdSetupError,
  OpenClawIdSetupRefusal,
} from "./authority-result.js";
import type { OpenClawIdAccount, UpgradeMember } from "./claw-store.js";
import { pendingInitialSetup } from "./client-trust.js";
import type { BindingApproval } from "./joint-binding.js";
import { ownerScopeDigest } from "./live-authority-inventory.js";
import type {
  createLiveAuthority,
  LiveAuthorityInputs,
  LocalSetup,
  OwnerPublicKeys,
} from "./live-authority.js";

const key = z.string().min(1).max(4096);
const confirmation = {
  bindingDigest: z.string().length(43),
  idToken: z.string().min(1).max(32768),
  enrollmentCode: z.string().min(1).max(32),
  confirmed: z.literal(true),
};
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("setup_cancel") }),
  z.strictObject({ action: z.literal("setup_key"), hostname: z.string().max(253) }),
  z.strictObject({
    action: z.literal("setup_prepare"),
    keys: z.strictObject({ ownerKey: key, rootPin: key, recoveryKey: key }),
  }),
  z.strictObject({
    action: z.literal("setup_commit"),
    ...confirmation,
    ownerProof: z.string().min(1).max(8192),
    reinvite: z
      .strictObject({
        members: z
          .array(
            z.strictObject({
              accountId: z.string().min(1).max(256),
              role: z.string().refine(isMemberRole),
            }),
          )
          .max(MAX_MEMBERS),
      })
      .optional(),
  }),
  z.strictObject({ action: z.literal("setup_resume"), ...confirmation }),
]);

type Live = Awaited<ReturnType<typeof createLiveAuthority>>;
type Attempt = {
  connection: AbortSignal;
  context: LocalSetup;
  prepared?: { approval: BindingApproval; keys: OwnerPublicKeys };
};

export type UpgradeSetup = {
  hostname: string;
  accountId: string;
  prepare: (attemptId: string, guard: () => void) => Promise<boolean>;
  cancel: (attemptId: string, guard: () => void) => Promise<boolean>;
  onDisconnectFailure: () => void;
  validateMembers: (members: UpgradeMember[]) => Promise<void>;
  commit: (
    successor: NonNullable<import("./claw-store.js").StoredClaw["client_trust"]>,
    code: string,
    expiresAtMs: number,
    reinvite: UpgradeMember[],
    guard: () => void,
  ) => Promise<boolean | undefined>;
};

export function createProductionSetup(
  audience: string,
  domain: string,
  live: () => Live | undefined,
  lifetime: AbortSignal,
  upgrade?: UpgradeSetup,
) {
  const accounts = new WeakMap<object, Pick<OpenClawIdAccount, "sub" | "exp">>();
  let attempt: Attempt | undefined;
  let confirming: string | undefined;
  let confirmed: { clawId: string; code: string; assertCurrent: () => void } | undefined;
  function setAttempt(next: Attempt | undefined) {
    attempt?.connection.removeEventListener("abort", onDisconnect);
    attempt = next;
    if (upgrade) {
      attempt?.connection.addEventListener("abort", onDisconnect, { once: true });
    }
  }
  async function cancelAttempt(candidate: Attempt, guard: () => void) {
    if (upgrade && !(await upgrade.cancel(candidate.context.clawId, guard))) {
      return false;
    }
    if (attempt === candidate) {
      setAttempt(undefined);
    }
    return true;
  }
  async function abandon(candidate: Attempt) {
    if (attempt === candidate && confirming !== candidate.context.clawId) {
      await cancelAttempt(candidate, () => {});
    }
  }
  function canCancelAttempt(candidate: Attempt, connection: AbortSignal) {
    return (
      candidate.connection === connection || (upgrade !== undefined && candidate.connection.aborted)
    );
  }
  async function rollbackAttempt(candidate: Attempt) {
    try {
      await cancelAttempt(candidate, () => {});
    } catch (error) {
      if (candidate.connection.aborted) {
        upgrade?.onDisconnectFailure();
      }
      throw error;
    }
  }
  async function cleanupDisconnectedAttempt() {
    if (upgrade && attempt?.connection.aborted) {
      await abandon(attempt).catch(upgrade.onDisconnectFailure);
    }
  }
  function onDisconnect() {
    void cleanupDisconnectedAttempt();
  }
  const account = (connection: object) => {
    const identity = accounts.get(connection);
    return identity &&
      identity.exp * 1000 > Date.now() &&
      connection instanceof AbortSignal &&
      !connection.aborted
      ? identity.sub
      : null;
  };
  const inputs: Pick<LiveAuthorityInputs, "authenticatedAccount" | "localSetup" | "approvesSetup"> =
    {
      authenticatedAccount: account,
      localSetup(connection) {
        return attempt?.connection === connection &&
          account(connection) === attempt.context.accountId
          ? attempt.context
          : null;
      },
      approvesSetup(connection, approval, keys) {
        confirmed?.assertCurrent();
        return Boolean(
          confirmed &&
          attempt?.connection === connection &&
          attempt.context.clawId === confirmed.clawId &&
          isDeepStrictEqual(attempt.prepared, { approval, keys }),
        );
      },
    };
  return {
    inputs,
    codeFor(clawId: string) {
      if (confirmed?.clawId === clawId) {
        confirmed.assertCurrent();
        return confirmed.code;
      }
      return null;
    },
    api: {
      signedIn(connection: AbortSignal, { sub, exp }: OpenClawIdAccount) {
        accounts.set(connection, { sub, exp });
      },
      async run(connection: AbortSignal, raw: unknown, guard: () => void) {
        const owner = live();
        const accountId = account(connection);
        const parsed = request.safeParse(raw);
        if (!owner || !accountId || !parsed.success || confirming) {
          return null;
        }
        const params = parsed.data;
        const assertCurrent = () => {
          lifetime.throwIfAborted();
          guard();
          if (account(connection) !== accountId) {
            throw new Error("OpenClaw ID sign-in changed");
          }
        };
        assertCurrent();
        const admitted = () => {
          try {
            guard();
            return true;
          } catch {
            return false;
          }
        };
        const { api, authority } = owner;
        if (upgrade && accountId !== upgrade.accountId) {
          if (params.action === "setup_key") {
            throw new OpenClawIdSetupError("upgrade_account_mismatch");
          }
          return null;
        }
        if (params.action === "setup_cancel") {
          if (!attempt || !canCancelAttempt(attempt, connection)) {
            return null;
          }
          return (await cancelAttempt(attempt, assertCurrent)) ? { cancelled: true } : null;
        }
        if (params.action === "setup_key") {
          const { hostname } = params;
          if (
            (upgrade && (hostname !== upgrade.hostname || authority.current())) ||
            !hostname.endsWith(`.${domain}`) ||
            !/^[a-z0-9-]{1,63}$/.test(hostname.slice(0, -domain.length - 1))
          ) {
            return null;
          }
          const context = {
            accountId,
            hostname,
            audience,
            clawId: randomBytes(16).toString("hex"),
            generation: randomBytes(16).toString("base64url"),
            grantId: randomBytes(16).toString("base64url"),
          };
          if (upgrade && !(await upgrade.prepare(context.clawId, assertCurrent))) {
            return null;
          }
          const candidate = { connection, context };
          setAttempt(candidate);
          try {
            assertCurrent();
            const gateway = await api.setupKey(connection);
            if (gateway) {
              return { ...context, ...gateway, scopeDigest: await ownerScopeDigest() };
            }
          } catch (error) {
            await abandon(candidate);
            throw error;
          }
          await abandon(candidate);
          return null;
        }
        const candidate = attempt;
        if (params.action === "setup_prepare") {
          if (candidate?.connection !== connection) {
            return null;
          }
          const approval = await api.prepareSetup(connection, params.keys);
          if (!approval || candidate !== attempt) {
            return null;
          }
          candidate.prepared = { approval: structuredClone(approval), keys: params.keys };
          return approval;
        }
        if (upgrade && params.action === "setup_resume") {
          return null;
        }
        const trust = authority.current()?.client_trust;
        const pending = pendingInitialSetup(trust);
        if (
          params.action === "setup_resume" &&
          pending &&
          trust?.publicBinding?.accountId !== accountId
        ) {
          throw new OpenClawIdSetupError("setup_account_mismatch");
        }
        const approval =
          params.action === "setup_resume"
            ? pending
              ? {
                  request: pending.request,
                  bindingDigest: pending.bindingDigest,
                  expiresAtMs: Date.now() + 120_000,
                }
              : null
            : candidate?.connection === connection
              ? candidate.prepared?.approval
              : null;
        if (
          !approval ||
          approval.request.kind !== "setup" ||
          approval.request.initial.accountId !== accountId ||
          approval.request.audience !== audience ||
          approval.bindingDigest !== params.bindingDigest ||
          Date.now() >= approval.expiresAtMs
        ) {
          return null;
        }
        const signal = AbortSignal.any([
          connection,
          lifetime,
          AbortSignal.timeout(resolveTimeoutMs("gateway.production-setup", 30_000)),
        ]);
        const code = params.enrollmentCode;
        const clawId = approval.request.initial.clawId;
        confirming = clawId;
        let published: boolean | undefined;
        try {
          const reinvite = params.action === "setup_commit" ? params.reinvite?.members : undefined;
          if (reinvite) {
            if (!upgrade) {
              return null;
            }
            await upgrade.validateMembers(reinvite);
          }
          assertCurrent();
          const session = await fetch(new URL("/v1/sessions", audience), {
            method: "POST",
            redirect: "error",
            signal,
            headers: { authorization: `Bearer ${params.idToken}` },
          });
          if (session.status !== 201) {
            throw new OpenClawIdSetupRefusal("account_session", {
              status: session.status,
              code: await discoveryErrorCode(session),
            });
          }
          const started = z
            .object({ account_id: z.literal(accountId), session: z.string().min(1) })
            .safeParse(await session.json().catch(() => undefined));
          if (!started.success) {
            throw new OpenClawIdSetupRefusal("account_session");
          }
          const identity = started.data;
          assertCurrent();
          const response = await fetch(new URL("/v2/claws/confirm", audience), {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              authorization: `Bearer ${identity.session}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ code, ...approval }),
          });
          if (response.status !== 204) {
            throw new OpenClawIdSetupRefusal("discovery_confirm", {
              status: response.status,
              code: await discoveryErrorCode(response),
            });
          }
          assertCurrent();
          confirmed = { clawId, code, assertCurrent };
          if (params.action === "setup_commit" && !(await api.commitSetup(connection, params))) {
            throw new OpenClawIdSetupRefusal("local_commit");
          }
          assertCurrent();
          if (upgrade) {
            const successor = authority.current()?.client_trust;
            if (!successor) {
              throw new OpenClawIdSetupRefusal("local_commit");
            }
            published = await upgrade.commit(
              successor,
              code,
              approval.expiresAtMs,
              reinvite ?? [],
              assertCurrent,
            );
            if (published !== undefined && attempt === candidate) {
              setAttempt(undefined);
            }
            if (published === false) {
              throw new OpenClawIdSetupRefusal("switch");
            }
            return published ? { published: true, clawId } : null;
          }
          setAttempt(undefined);
          const publication = await authority.clientRecovery.publish(signal);
          if (publication?.state !== "published") {
            throw new OpenClawIdSetupRefusal("publish");
          }
          return { published: true, clawId };
        } finally {
          confirmed = undefined;
          confirming = undefined;
          if (
            upgrade &&
            candidate &&
            published === undefined &&
            (authority.current()?.client_trust?.binding.clawId === clawId || !admitted())
          ) {
            await rollbackAttempt(candidate);
          }
          await cleanupDisconnectedAttempt();
        }
      },
    },
  };
}
