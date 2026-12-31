import { randomUUID } from "node:crypto";
import type {
  PluginGatewayAccessAuthority,
  PluginLogger,
  PluginRuntime,
  PluginStateKeyedStore,
  VisitorGrantStopOutcome,
} from "../api.js";
import type { ReadVisitorGatewayAccess } from "./access.js";
import { visitorTargetKey, type VisitorTarget, type VisitorPolicyClient } from "./cloudflare.js";
import type { VisitorAccessConfig } from "./config.js";
import {
  VisitorAccessError,
  VisitorAmbiguousGrantError,
  VisitorMutationRejected,
  VisitorStaleGrantError,
} from "./errors.js";
import {
  compareAndSetGrantOnboarding,
  invitationMetadata,
  visitorGrantTarget,
  type ActiveVisitorInvitation,
  visitorIdentityKeys,
  type VisitorGrant,
  type VisitorInvitationContext,
  type VisitorOnboardingCompareAndSet,
  type VisitorOnboardingUpdate,
} from "./grant-record.js";
import { visitorInviteResult } from "./invite-result.js";
import type { VisitorInviteDetails, VisitorRevokeDetails } from "./tool-results.js";
import {
  grantIdSchema,
  inviteSchema,
  parseVisitorInput,
  renewalSchema,
  revokeSchema,
  type VisitorRenewalInput,
  type VisitorRecipient,
} from "./visitor-input.js";
import { listVisitors } from "./visitor-list.js";

const DAY_MS = 86_400_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function visitorStopRecovery(stop: VisitorRevokeDetails["stop"]) {
  if (stop.status === "stopped") {
    return "";
  }
  const worker = stop.workerIds?.length ? " on worker " + stop.workerIds.join(", ") : "";
  return (
    " Background-command termination" +
    worker +
    " is unconfirmed. Inspect the affected session's worker placement and use placement Stop or reclaim to end any remaining commands. Access remains revoked."
  );
}

function recipientTarget(recipient: VisitorRecipient): VisitorTarget {
  return "email" in recipient ? recipient.email : recipient.githubAccountId;
}

type LiveVisitorGrant = {
  grant: VisitorGrant;
  controller: AbortController;
  ending?: Promise<VisitorGrantStopOutcome>;
};

export class VisitorAccessService {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly grants = new Map<string, LiveVisitorGrant>();
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private initialized: Promise<void> | undefined;
  private ready = false;
  private closed = false;

  constructor(
    private readonly readLimits: () => Pick<VisitorAccessConfig, "maxVisitors" | "defaultTtlDays">,
    private readonly store: PluginStateKeyedStore<VisitorGrant>,
    private readonly policy: VisitorPolicyClient,
    private readonly logger: PluginLogger,
    private readonly readAccess: ReadVisitorGatewayAccess,
    private readonly resolveGitHubAccount: PluginRuntime["gateway"]["resolveGitHubAccount"],
    private readonly signal: AbortSignal | undefined,
    private readonly terminateGrant: (grantId: string) => Promise<VisitorGrantStopOutcome>,
  ) {}

  initialize(): Promise<void> {
    return (this.initialized ??= this.serialize(async () => {
      const entries = await this.store.entries();
      this.assertOpen();
      for (const { value } of entries) {
        if (
          grantIdSchema.safeParse(value.grantId).success ||
          (value.expiresAt !== null && value.expiresAt <= Date.now())
        ) {
          await this.publishGrant(value, false);
        }
      }
      this.ready = true;
      this.scheduleExpiry();
    }));
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    for (const { controller } of this.grants.values()) {
      controller.abort(new VisitorAccessError("Visitor access is stopping."));
    }
    this.grants.clear();
  }

  private assertOpen(): void {
    this.signal?.throwIfAborted();
    if (this.closed) {
      throw new VisitorAccessError("Visitor access is stopping; retry after the Gateway starts.");
    }
  }

  authorize(
    emails: readonly string[],
    githubAccountIds: readonly number[] = [],
  ): PluginGatewayAccessAuthority | undefined {
    return this.readAuthority(emails, undefined, githubAccountIds);
  }

  resume(
    emails: readonly string[],
    grantId: string,
    githubAccountIds: readonly number[] = [],
  ): PluginGatewayAccessAuthority | undefined {
    return this.readAuthority(emails, grantId, githubAccountIds);
  }

  private findActiveGrant(keys: Iterable<string>, grantId?: string): LiveVisitorGrant | undefined {
    this.assertOpen();
    if (!this.ready) {
      throw new VisitorAccessError("Visitor access is starting; retry shortly.");
    }
    const now = Date.now();
    for (const key of keys) {
      const entry = this.grants.get(key);
      if (
        entry !== undefined &&
        (grantId === undefined || entry.grant.grantId === grantId) &&
        grantIdSchema.safeParse(entry.grant.grantId).success &&
        !entry.controller.signal.aborted &&
        (entry.grant.expiresAt === null || entry.grant.expiresAt > now)
      ) {
        return entry;
      }
    }
    return undefined;
  }

  findActiveInvitation(grantId: string): ActiveVisitorInvitation | undefined {
    const state = this.findActiveGrant(this.grants.keys(), grantId);
    return state && { ...structuredClone(state.grant), grantId };
  }

  compareAndSetOnboarding(params: VisitorOnboardingCompareAndSet) {
    return this.serialize(async (): Promise<VisitorOnboardingUpdate> => {
      const state = this.findActiveGrant(this.grants.keys(), params.grantId);
      if (!state) {
        return { applied: false, reason: "inactive" };
      }
      const key = visitorTargetKey(visitorGrantTarget(state.grant));
      const store = this.actionStore(() => {
        params.assertCurrent?.();
        if (!this.findActiveGrant([key], params.grantId)) {
          throw new VisitorAccessError(
            "Visitor access ended during onboarding. Invite again to retry.",
          );
        }
      });
      const current = await store.lookup(key);
      if (!current || current.grantId !== params.grantId) {
        return { applied: false, reason: "inactive" };
      }
      const result = compareAndSetGrantOnboarding(current, params, Date.now());
      if (result.applied) {
        await this.registerGrant({ ...current, onboarding: result.onboarding }, store);
      }
      return structuredClone(result);
    }, params.assertCurrent);
  }

  private readAuthority(
    emails: readonly string[],
    grantId?: string,
    githubAccountIds: readonly number[] = [],
  ): PluginGatewayAccessAuthority | undefined {
    const state = this.findActiveGrant(visitorIdentityKeys({ emails, githubAccountIds }), grantId);
    if (!state) {
      return undefined;
    }
    const assertCurrent = () => {
      this.assertOpen();
      if (state.grant.expiresAt !== null && state.grant.expiresAt <= Date.now()) {
        void this.endGrant(state, "Visitor access expired.").catch((error: unknown) =>
          this.logger.error(`visitor-access expiry settlement failed: ${String(error)}`),
        );
      }
      if (
        this.grants.get(visitorTargetKey(visitorGrantTarget(state.grant))) !== state ||
        state.controller.signal.aborted
      ) {
        throw new VisitorAccessError("Visitor access ended. Ask a maintainer to renew access.");
      }
    };
    return Object.freeze({
      grantId: state.grant.grantId,
      assertCurrent,
      signal: this.signal
        ? AbortSignal.any([state.controller.signal, this.signal])
        : state.controller.signal,
    });
  }

  private endGrant(state: LiveVisitorGrant, message: string): Promise<VisitorGrantStopOutcome> {
    state.controller.abort(new VisitorAccessError(message));
    const grantId = state.grant.grantId;
    if (!grantId) {
      return Promise.resolve({ status: "stopped" });
    }
    return (state.ending ??= Promise.resolve()
      .then(() => this.terminateGrant(grantId))
      .catch((error: unknown): VisitorGrantStopOutcome => {
        this.logger.warn(`Visitor background-command termination is unconfirmed: ${String(error)}`);
        return { status: "unconfirmed" };
      }));
  }

  private async publishGrant(grant: VisitorGrant, settleExpired = true): Promise<void> {
    if (this.closed) {
      return;
    }
    const key = visitorTargetKey(visitorGrantTarget(grant));
    const previous = this.grants.get(key);
    if (previous && previous.grant.grantId !== grant.grantId) {
      await this.endGrant(previous, "Visitor access ended after replacement.");
    }
    if (previous && previous.grant.expiresAt !== null && previous.grant.expiresAt <= Date.now()) {
      await this.endGrant(previous, "Visitor access expired.");
    }
    const state =
      previous && previous.grant.grantId === grant.grantId
        ? previous
        : { grant, controller: new AbortController() };
    state.grant = grant;
    this.grants.set(key, state);
    if (grant.expiresAt !== null && grant.expiresAt <= Date.now()) {
      if (settleExpired) {
        await this.endGrant(state, "Visitor access ended.");
      } else {
        state.controller.abort(new VisitorAccessError("Visitor access ended."));
        state.ending = Promise.resolve({ status: "unconfirmed" });
      }
    }
  }

  private scheduleExpiry(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (this.closed) {
      return;
    }
    let next = Infinity;
    for (const { grant, controller } of this.grants.values()) {
      if (!controller.signal.aborted && grant.expiresAt !== null) {
        next = Math.min(next, grant.expiresAt);
      }
    }
    if (next === Infinity) {
      return;
    }
    this.expiryTimer = setTimeout(
      () => {
        this.expiryTimer = undefined;
        const now = Date.now();
        for (const state of this.grants.values()) {
          const { grant } = state;
          if (grant.expiresAt !== null && grant.expiresAt <= now) {
            void this.endGrant(state, "Visitor access expired.").catch((error: unknown) =>
              this.logger.error(`visitor-access expiry settlement failed: ${String(error)}`),
            );
          }
        }
        this.scheduleExpiry();
      },
      Math.max(0, Math.min(next - Date.now(), MAX_TIMER_DELAY_MS)),
    );
    this.expiryTimer.unref();
  }

  private async registerGrant(
    grant: VisitorGrant,
    store: PluginStateKeyedStore<VisitorGrant, 2>,
  ): Promise<void> {
    this.assertOpen();
    const key = visitorTargetKey(visitorGrantTarget(grant));
    const previous = this.grants.get(key);
    if (previous && previous.grant.grantId !== grant.grantId) {
      await this.endGrant(previous, "Visitor access ended after replacement.");
    }
    await store.register(key, grant);
    await this.publishGrant(grant);
    this.scheduleExpiry();
  }

  private async deleteGrant(
    email: string,
    store: PluginStateKeyedStore<VisitorGrant, 2>,
  ): Promise<void> {
    this.assertOpen();
    const state = this.grants.get(email);
    if (state) {
      await this.endGrant(state, "Visitor access ended.");
    }
    await store.delete(email);
    this.grants.delete(email);
    this.scheduleExpiry();
  }

  private serialize<T>(operation: () => Promise<T>, assertCurrent?: () => void): Promise<T> {
    const result = this.pending.then(() => {
      this.assertOpen();
      assertCurrent?.();
      return operation();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  async waitForIdle(): Promise<void> {
    await this.pending;
  }

  private actionStore(assertCurrent?: () => void): PluginStateKeyedStore<VisitorGrant, 2> {
    if (!this.store.withCurrent) {
      throw new VisitorAccessError(
        "This Gateway cannot authorize visitor grant writes. Update OpenClaw before managing visitors.",
      );
    }
    return this.store.withCurrent({
      assertCurrent: () => {
        this.assertOpen();
        assertCurrent?.();
      },
    });
  }

  private async resolveTarget(input: {
    email?: string;
    github?: string;
  }): Promise<{ target: VisitorTarget; githubLogin?: string }> {
    if (input.email) {
      return { target: input.email };
    }
    if (!input.github) {
      throw new VisitorAccessError("Provide an email or GitHub login.");
    }
    if (!this.resolveGitHubAccount) {
      throw new VisitorAccessError(
        "This Gateway cannot resolve GitHub accounts. Update OpenClaw before managing GitHub visitors.",
      );
    }
    const result = await this.resolveGitHubAccount({ login: input.github, signal: this.signal });
    this.assertOpen();
    if (result.error) {
      const { statusCode, retryAtMs, credentialConfigured, message } = result.error;
      if (statusCode === 404) {
        throw new VisitorAccessError(
          `GitHub login ${input.github} was not found. Check the login and retry.`,
        );
      }
      if (statusCode === 400) {
        throw new VisitorAccessError(
          `${input.github} is not a valid GitHub login. Check the login and retry.`,
        );
      }
      if (statusCode === 429) {
        const retry =
          retryAtMs === undefined
            ? "retry later"
            : `retry after ${new Date(retryAtMs).toISOString()}`;
        const hint = credentialConfigured
          ? ""
          : " Configure gateway.controlUi.github.token to increase the GitHub API quota.";
        throw new VisitorAccessError(
          `GitHub rate limit reached while resolving ${input.github}; ${retry}.${hint}`,
        );
      }
      throw new VisitorAccessError(`GitHub account lookup failed (${message}). Retry later.`);
    }
    return { target: result.accountId, githubLogin: result.login };
  }

  invite(
    raw: unknown,
    { invitedVia, invitedBy, signInUrl, assertCurrent }: VisitorInvitationContext,
    operation: "invite" | "renew" = "invite",
    { forControlUi = false } = {},
  ): Promise<{ text: string; details: VisitorInviteDetails }> {
    return this.serialize(async () => {
      let mutationStarted = false;
      try {
        const store = this.actionStore(assertCurrent);
        const parsed =
          operation === "renew"
            ? {
                kind: "renew" as const,
                input: parseVisitorInput<VisitorRenewalInput>(renewalSchema, raw),
              }
            : { kind: "invite" as const, input: parseVisitorInput(inviteSchema, raw) };
        const input = parsed.input;
        if (input.forever && input.days !== undefined) {
          throw new VisitorAccessError("Choose days or forever: true, not both.");
        }
        const days = input.days ?? this.readLimits().defaultTtlDays;
        let expiresAt: number | null = null;
        if (!input.forever) {
          if (!days) {
            throw new VisitorAccessError(
              "No default duration is configured. Pass days or explicitly pass forever: true.",
            );
          }
          expiresAt = Date.now() + days * DAY_MS;
        }
        const renewal = parsed.kind === "renew" ? parsed.input : undefined;
        const recovery =
          renewal && (renewal.email !== undefined || renewal.github !== undefined)
            ? renewal
            : undefined;
        const selectedTarget = renewal ? recipientTarget(renewal.selectedRecipient) : undefined;
        const mismatch = () =>
          new VisitorAccessError(
            "The entered recipient does not match the selected invitation. No changes were made. Enter the selected email or a current GitHub login for the selected account.",
          );
        if (recovery && (typeof selectedTarget === "string") !== (recovery.email !== undefined)) {
          throw mismatch();
        }
        const { target, githubLogin: resolvedLogin } = recovery
          ? await this.resolveTarget(recovery)
          : parsed.kind === "renew"
            ? await this.renewalTarget(store, parsed.input.grantId, selectedTarget)
            : await this.resolveTarget(parsed.input);
        if (recovery && target !== selectedTarget) {
          throw mismatch();
        }
        if (typeof target === "number") {
          this.policy.assertGithubConfigured();
        }
        const key = visitorTargetKey(target);
        const previous = await store.lookup(key);
        const assertSelectionCurrent = () => {
          assertCurrent();
          if (!renewal) {
            return;
          }
          if (!previous || previous.grantId !== renewal.grantId) {
            throw new VisitorStaleGrantError(
              "The selected invitation no longer matches this recipient. Review the visitor list before trying again.",
            );
          }
          if (previous.expiresAt !== null && previous.expiresAt <= Date.now()) {
            throw new VisitorStaleGrantError(
              "This invitation has expired. Review the visitor list and use Invite visitor for a new invitation.",
            );
          }
        };
        assertSelectionCurrent();
        const now = Date.now();
        const githubLogin =
          operation === "renew" ? previous?.githubLogin : (resolvedLogin ?? previous?.githubLogin);
        const provenance = invitedVia?.slice(0, 256) ?? previous?.invitedVia;
        const createGrant = (retained: VisitorGrant | undefined): VisitorGrant => ({
          ...(typeof target === "string" ? { email: target } : { githubAccountId: target }),
          ...(githubLogin ? { githubLogin } : {}),
          ...(provenance ? { invitedVia: provenance } : {}),
          ...invitationMetadata(
            retained,
            {
              invitedBy:
                forControlUi && retained
                  ? input.note === undefined
                    ? undefined
                    : (invitedBy ?? null)
                  : invitedBy,
              note: input.note,
            },
            now,
          ),
          createdAt: retained?.createdAt ?? now,
          expiresAt,
        });
        const accountSeats = await this.policy.readAccountSeats(assertSelectionCurrent);
        let gatewayAccess = "";
        let invitationLogin = resolvedLogin;
        await this.policy.update(
          async (targets) => {
            const entries = await store.entries();
            const known = new Set([
              ...targets.map(visitorTargetKey),
              ...entries.map((entry) => entry.key),
            ]);
            const { maxVisitors } = this.readLimits();
            if (!known.has(key) && known.size >= maxVisitors) {
              throw new VisitorAccessError(
                `Visitor limit (${maxVisitors}) reached. Revoke an existing visitor before inviting another.`,
              );
            }
            const access = await this.readAccess(typeof target === "number" ? [target] : []);
            access.assertInvitable(target);
            gatewayAccess = access.describe(target, { includeSignInStatus: !forControlUi });
            if (operation === "renew" && typeof target === "number") {
              invitationLogin = resolvedLogin ?? access.githubLogin(target);
            }
            assertSelectionCurrent();
            if (!renewal) {
              mutationStarted = true;
            }
            if (!previous) {
              await this.registerGrant({ ...createGrant(undefined), expiresAt: now }, store);
            }
            return [...new Set([...targets, target])];
          },
          assertSelectionCurrent,
          () => {
            mutationStarted = true;
          },
        );
        assertSelectionCurrent();
        const continuous =
          previous &&
          grantIdSchema.safeParse(previous.grantId).success &&
          (renewal !== undefined || previous.expiresAt === null || previous.expiresAt > Date.now());
        const grantId =
          renewal?.grantId ?? (continuous ? grantIdSchema.parse(previous.grantId) : randomUUID());
        const grant = {
          ...createGrant(forControlUi && !continuous ? undefined : previous),
          grantId,
        };
        if (!renewal && !continuous) {
          grant.onboarding = { state: "pending", updatedAt: now };
        }
        const writeStore = renewal
          ? this.actionStore(assertSelectionCurrent)
          : continuous
            ? this.actionStore(() => {
                assertCurrent();
                if (previous.expiresAt !== null && previous.expiresAt <= Date.now()) {
                  throw new VisitorAccessError(
                    "The previous visitor grant expired before renewal was recorded. Check the grant and invite again.",
                  );
                }
              })
            : store;
        mutationStarted = true;
        await this.registerGrant(grant, writeStore);
        return visitorInviteResult({
          accountSeats,
          renewed: forControlUi ? Boolean(continuous) : previous !== undefined,
          target,
          grant:
            forControlUi && renewal && typeof target === "number"
              ? { ...grant, githubLogin: invitationLogin }
              : grant,
          gatewayAccess,
          signInUrl,
          noteSupplied: input.note !== undefined,
        });
      } catch (error) {
        if (!mutationStarted) {
          throw new VisitorMutationRejected(error);
        }
        throw error;
      }
    }, assertCurrent);
  }

  private async renewalTarget(
    store: Pick<PluginStateKeyedStore<VisitorGrant>, "entries">,
    grantId: string,
    selectedTarget?: VisitorTarget,
  ) {
    const grant = this.selectInvitation(await store.entries(), grantId, "renew", selectedTarget)[0]
      ?.value;
    if (!grant) {
      throw new VisitorAccessError("This invitation no longer exists. Refresh the visitor list.");
    }
    return { target: visitorGrantTarget(grant), githubLogin: undefined };
  }

  private selectInvitation(
    entries: Awaited<ReturnType<PluginStateKeyedStore<VisitorGrant>["entries"]>>,
    grantId: string,
    action: "renew" | "cancel",
    selectedTarget?: VisitorTarget,
  ) {
    const selected = entries.filter(({ value }) => value.grantId === grantId);
    if (selected.length > 1) {
      throw new VisitorAmbiguousGrantError(
        `Multiple invitations have that grantId. List visitors and ${action} by an exact target.`,
      );
    }
    if (
      selectedTarget !== undefined &&
      (selected.length !== 1 || visitorGrantTarget(selected[0]!.value) !== selectedTarget)
    ) {
      throw new VisitorStaleGrantError(
        "The selected invitation no longer matches this recipient. Review the visitor list before trying again.",
      );
    }
    return selected;
  }

  revoke(
    raw: unknown,
    assertCurrent: () => void,
    selectedRecipient?: VisitorRecipient,
  ): Promise<{ text: string; details: VisitorRevokeDetails }> {
    return this.serialize(async () => {
      let mutationStarted = false;
      try {
        const store = this.actionStore(assertCurrent);
        const input = parseVisitorInput(revokeSchema, raw);
        if (selectedRecipient && !input.grantId) {
          throw new VisitorAccessError("Select one invitation to revoke.");
        }
        if (
          (input.profileId || input.grantId) &&
          Object.values(input).filter((value) => value !== undefined).length !== 1
        ) {
          throw new VisitorAccessError(
            "Choose profileId, grantId, or email/GitHub; do not combine selectors.",
          );
        }
        if (!input.email && !input.github && !input.profileId && !input.grantId) {
          throw new VisitorAccessError("Provide a profileId, grantId, email, or GitHub login.");
        }
        const entries = await store.entries();
        const directTarget =
          input.email ?? (input.github ? (await this.resolveTarget(input)).target : undefined);
        const recordedAccountIds = entries.flatMap(({ value }) =>
          "githubAccountId" in value ? [value.githubAccountId] : [],
        );
        const selection = input.profileId
          ? await this.readAccess(recordedAccountIds)
          : typeof directTarget === "number"
            ? await this.readAccess([directTarget])
            : undefined;
        const profileId =
          input.profileId ??
          (directTarget === undefined ? undefined : selection?.profileId(directTarget));
        const profile = profileId ? selection?.resolveProfile(profileId) : undefined;
        if (!input.email && input.github && typeof directTarget === "number") {
          selection?.assertGithubSelection(input.github, directTarget);
        }
        if (input.profileId && !profile) {
          throw new VisitorAccessError(
            "Profile not found. Use the current profileId from visitor_list.",
          );
        }
        const access =
          profile && !input.profileId ? await this.readAccess(recordedAccountIds) : selection;
        assertCurrent();
        const selected = profile
          ? entries.filter(
              ({ value }) => access?.profileId(visitorGrantTarget(value)) === profile.id,
            )
          : input.grantId
            ? this.selectInvitation(
                entries,
                input.grantId,
                "cancel",
                selectedRecipient ? recipientTarget(selectedRecipient) : undefined,
              )
            : entries.filter(
                ({ key }) => directTarget !== undefined && key === visitorTargetKey(directTarget),
              );
        const targets = new Map(selected.map(({ key, value }) => [key, visitorGrantTarget(value)]));
        if (directTarget !== undefined) {
          targets.set(visitorTargetKey(directTarget), directTarget);
        }
        const revokeSelected = async (
          assertProfileCurrent?: () => void,
        ): Promise<{ text: string; details: VisitorRevokeDetails }> => {
          const assertRevocationCurrent = () => {
            assertCurrent();
            assertProfileCurrent?.();
          };
          const currentStore = this.actionStore(assertRevocationCurrent);
          const now = Date.now();
          mutationStarted = true;
          for (const { value } of selected) {
            if (value.expiresAt === null || value.expiresAt > now) {
              await this.registerGrant({ ...value, expiresAt: now }, currentStore);
            }
          }
          const outcomes = await Promise.all(
            selected.map(async ({ key }) => {
              const state = this.grants.get(key);
              return state
                ? await this.endGrant(state, "Visitor access ended.")
                : { status: "stopped" as const };
            }),
          );
          const workerIds = [
            ...new Set(
              outcomes.flatMap((outcome) =>
                outcome.status === "unconfirmed" ? (outcome.workerIds ?? []) : [],
              ),
            ),
          ];
          const stop: VisitorRevokeDetails["stop"] = outcomes.some(
            (outcome) => outcome.status === "unconfirmed",
          )
            ? { status: "unconfirmed", ...(workerIds.length ? { workerIds } : {}) }
            : { status: "stopped" };
          let removed = false;
          await this.policy.update((policyTargets) => {
            assertRevocationCurrent();
            removed =
              selected.length > 0 ||
              policyTargets.some((target) => targets.has(visitorTargetKey(target)));
            return policyTargets.filter((target) => !targets.has(visitorTargetKey(target)));
          }, assertRevocationCurrent);
          for (const key of targets.keys()) {
            await this.deleteGrant(key, currentStore);
          }
          const who = input.profileId
            ? `profile ${input.profileId}`
            : input.grantId
              ? `invitation ${input.grantId}`
              : !input.email && input.github
                ? `@${input.github} (GitHub account ${directTarget})`
                : [...targets.keys()].join(", ");
          const githubAccountIds = [...targets.values()]
            .filter((target) => typeof target === "number")
            .toSorted((left, right) => left - right);
          return {
            text: removed
              ? `Revoked visitor access for ${who}.${visitorStopRecovery(stop)}`
              : `No visitor grant found for ${who}; nothing to revoke.`,
            details: {
              outcome: removed ? "revoked" : "not_found",
              stop,
              emails: [...targets.values()]
                .filter((target) => typeof target === "string")
                .toSorted(),
              ...(githubAccountIds.length ? { githubAccountIds } : {}),
              ...(!input.email && input.github ? { githubLogin: input.github } : {}),
            },
          };
        };
        const withRecordedTargets = (assertSelectionCurrent?: () => void) =>
          profile && access
            ? access.withProfile(
                profile.id,
                selected.map(({ value }) => visitorGrantTarget(value)),
                (assertTargetsCurrent) =>
                  revokeSelected(() => {
                    assertSelectionCurrent?.();
                    assertTargetsCurrent();
                  }),
              )
            : revokeSelected(assertSelectionCurrent);
        return profile && selection && typeof directTarget === "number"
          ? await selection.withProfile(profile.id, [directTarget], withRecordedTargets)
          : await withRecordedTargets();
      } catch (error) {
        if (!mutationStarted) {
          throw new VisitorMutationRejected(error);
        }
        throw error;
      }
    }, assertCurrent);
  }

  list(assertCurrent: () => void, raw: unknown = {}, { forControlUi = false } = {}) {
    return this.serialize(
      () =>
        listVisitors(raw, {
          forControlUi,
          store: this.store,
          policy: this.policy,
          readAccess: this.readAccess,
          readLimits: this.readLimits,
          assertCurrent: () => {
            this.assertOpen();
            assertCurrent();
          },
        }),
      assertCurrent,
    );
  }

  sweep(): Promise<void> {
    return this.serialize(async () => {
      const store = this.actionStore();
      const entries = await store.entries();
      const expired = new Set(
        entries
          .filter(({ value }) => value.expiresAt !== null && value.expiresAt <= Date.now())
          .map((entry) => entry.key),
      );
      for (const { key, value } of entries) {
        if (expired.has(key)) {
          await this.publishGrant(value);
        }
      }
      this.scheduleExpiry();
      const managed = new Set(entries.map((entry) => entry.key));
      await this.policy.update(async (targets) => {
        const keys = new Set(targets.map(visitorTargetKey));
        for (const target of targets) {
          const key = visitorTargetKey(target);
          if (!managed.has(key)) {
            this.logger.warn(
              `visitor-access: unmanaged policy ${typeof target === "string" ? "email" : "GitHub account"} ${target}; retained.`,
            );
          }
        }
        for (const { key, value } of entries) {
          if (value.grantId === undefined && !expired.has(key) && keys.has(key)) {
            await this.registerGrant({ ...value, grantId: randomUUID() }, store);
          }
          if (!keys.has(key) && !expired.has(key)) {
            this.logger.warn(
              `visitor-access: ${key} is recorded but missing from policy; invite again to restore access or revoke to remove the record.`,
            );
          }
        }
        return targets.filter((target) => !expired.has(visitorTargetKey(target)));
      });
      for (const email of expired) {
        await this.deleteGrant(email, store);
        this.logger.info(`visitor-access: expired grant removed for ${email}.`);
      }
    });
  }
}
