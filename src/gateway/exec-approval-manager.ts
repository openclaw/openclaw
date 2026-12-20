import { publishApprovalDecision } from "../infra/approval-decision-events.js";
import { prepareExecApprovalPresentation } from "../infra/approval-presentation.js";
import type { ExecApprovalDecision, ExecApprovalRequestPayload } from "../infra/exec-approvals.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  ApprovalMutationRefusedError,
  createExecApprovalMutationGuard,
  isExecApprovalMutationRefused,
} from "./exec-approval-authority.js";
import { prepareExecApprovalConsumption } from "./exec-approval-consumption.js";
import { ExecApprovalExpiry } from "./exec-approval-expiry.js";
import type {
  ExecApprovalDurableLookup,
  ExecApprovalForceDenyResult,
  ExecApprovalManagerOptions,
  ExecApprovalRecord,
  ExecApprovalReadAuthority,
  ExecApprovalResolutionSource,
  ExecApprovalResolveResult,
  ExecApprovalResolveOptions,
} from "./exec-approval-manager.types.js";
import { PARTICIPATION_APPROVAL_DETAIL_REDACTED } from "./exec-approval-participation-detail.js";
import {
  assertExecApprovalMutationPersistenceCurrent,
  assertUncertainExecApprovalPersistenceCurrent,
  captureExecApprovalMutationPersistence,
  readUncertainExecApprovalVerdict,
  runWithExecApprovalMutationPersistence,
  type ExecApprovalMutationPersistence,
} from "./exec-approval-recovery.js";
import {
  createExecApprovalRecord,
  prepareExecApprovalRegistration,
} from "./exec-approval-registration.js";
import { assertExecApprovalStandingGrantCurrent } from "./exec-approval-resolution-authority.js";
import {
  prepareExecApprovalStandingGrant,
  projectRepairedApprovalResolution,
} from "./exec-approval-results.js";
import {
  consumeOperatorApprovalAllowOnce,
  forceDenyOperatorApproval,
  getOperatorApprovalDetailed,
  insertOperatorApproval,
  isOperatorApprovalStoreOutcomeUnknown,
  resolveOperatorApproval,
  type ForceDenyOperatorApprovalResult,
  type OperatorApprovalKind,
  type OperatorApprovalRecord,
  type OperatorApprovalResolver,
  type OperatorApprovalTerminalReason,
  type ResolveOperatorApprovalResult,
} from "./operator-approval-store.js";
import type {
  ExecApprovalPreparedConsumption,
  OperatorApprovalStoreGuard,
} from "./operator-approval-store.types.js";

export type {
  ExecApprovalRecord,
  OperatorApprovalLifecycleEvent,
  OperatorStandingGrantMintSpec,
} from "./exec-approval-manager.types.js";

export class ExecApprovalManager<
  TPayload = ExecApprovalRequestPayload,
> extends ExecApprovalExpiry<TPayload> {
  private readonly protectedStdinClaims = new WeakMap<ExecApprovalRecord<TPayload>, symbol>();

  constructor(protected readonly options: ExecApprovalManagerOptions<TPayload>) {
    super(options.scheduler);
  }

  override get approvalKind(): OperatorApprovalKind {
    return this.options.approvalKind ?? "exec";
  }

  override get runtimeEpoch(): string {
    return this.options.persistence.runtimeEpoch;
  }

  create(request: TPayload, timeoutMs: number, id?: string | null): ExecApprovalRecord<TPayload> {
    this.assertNotRetired();
    return createExecApprovalRecord(request, timeoutMs, id);
  }

  createProtectedStdinApproval(
    request: TPayload,
    timeoutMs: number,
    id?: string | null,
  ): { record: ExecApprovalRecord<TPayload>; claim: symbol } {
    if (this.approvalKind !== "exec") {
      throw new Error("Protected stdin requires an exec approval manager");
    }
    const record = this.create(
      {
        ...request,
        allowedDecisions: ["allow-once", "deny"],
        warningText: "Allows this exact command to receive one private value over stdin.",
      },
      timeoutMs,
      id,
    );
    const claim = Symbol("protected stdin approval");
    this.protectedStdinClaims.set(record, claim);
    return { record, claim };
  }

  readProtectedStdinClaim(record: ExecApprovalRecord<TPayload>): symbol | undefined {
    return this.protectedStdinClaims.get(record);
  }

  isProtectedStdinClaim(record: ExecApprovalRecord<TPayload>, claim: symbol): boolean {
    return this.protectedStdinClaims.get(record) === claim;
  }

  async register(
    record: ExecApprovalRecord<TPayload>,
    _timeoutMs: number,
  ): Promise<{ decision: Promise<ExecApprovalDecision | null> }> {
    this.assertNotRetired();
    return this.trackMutation(async () => {
      const requestSignal = getAsyncWorkSignal();
      const assertCurrent = () => {
        requestSignal?.throwIfAborted();
        this.assertNotRetired();
      };
      assertCurrent();
      const persistence = this.options.persistence;
      const prepared = prepareExecApprovalPresentation(
        this.approvalKind,
        record.request,
        this.protectedStdinClaims.has(record)
          ? ["allow-once", "deny"]
          : this.options.resolveAllowedDecisions?.(record.request),
      );
      const presentation =
        prepared.kind === "plugin" && record.participantSessionGrant
          ? {
              ...prepared,
              scope: {
                kind: "participant-session-grant" as const,
                ...record.participantSessionGrant,
              },
            }
          : prepared;
      const existing = this.pending.get(record.id);
      if (existing) {
        if (existing.record.resolvedAtMs === undefined) {
          return { decision: existing.promise };
        }
        throw new Error(`approval id '${record.id}' already resolved`);
      }

      const approval = await prepareExecApprovalRegistration({
        record,
        kind: this.approvalKind,
        presentation:
          record.participation?.creatorOnly && presentation.kind === "plugin" && presentation.detail
            ? { ...presentation, detail: PARTICIPATION_APPROVAL_DETAIL_REDACTED }
            : presentation,
        runtimeEpoch: persistence.runtimeEpoch,
        resolveAudienceSessionKeys: this.options.resolveAudienceSessionKeys,
      });
      assertCurrent();
      const inserted = await insertOperatorApproval({
        approval,
        databaseOptions: persistence.databaseOptions,
        assertCurrent,
      });
      if (inserted.outcome === "conflict") {
        throw new Error(`approval id '${record.id}' conflicts with persisted state`);
      }
      this.assertNotRetired();
      const raced = this.pending.get(record.id);
      if (raced) {
        if (raced.record.resolvedAtMs === undefined) {
          return { decision: raced.promise };
        }
        throw new Error(`approval id '${record.id}' already resolved`);
      }
      const promise = this.registerEntry(record);
      for (const signal of record.approvalSignals ?? []) {
        if (signal.aborted) {
          this.scheduleSignalClosure(record.id);
          continue;
        }
        signal.addEventListener(
          "abort",
          () => {
            this.scheduleSignalClosure(record.id);
          },
          { once: true },
        );
      }
      if (inserted.outcome === "inserted") {
        this.emitLifecycle({ phase: "pending", record: inserted.record });
      }
      return { decision: promise };
    });
  }

  private scheduleSignalClosure(recordId: string): void {
    void this.forceDenyDetailed(recordId, "run-aborted", { kind: "system", id: null }, "cancelled")
      .then((closed) => {
        if (closed?.outcome === "denied" && closed.liveRecord) {
          this.options.onExpired?.(closed.record, closed.liveRecord);
        }
      })
      .catch((error: unknown) => {
        this.reportError(error, { approvalId: recordId, operation: "expire" });
      });
  }

  async resolveDetailed(
    recordId: string,
    decision: ExecApprovalDecision,
    resolver: OperatorApprovalResolver,
    localResolvedBy: string | null = null,
    localResolutionSource: ExecApprovalResolutionSource = "operator",
    options: ExecApprovalResolveOptions = {},
  ): Promise<ExecApprovalResolveResult<TPayload>> {
    if (this.retired) {
      return { outcome: "not-found" };
    }
    options.guard?.assertCurrent();
    options.assertCurrent?.();
    const capturedEntry = this.pending.get(recordId);
    if (
      capturedEntry &&
      this.protectedStdinClaims.has(capturedEntry.record) &&
      (decision === "allow-always" ||
        (decision === "allow-once" && localResolutionSource !== "operator"))
    ) {
      throw new ApprovalMutationRefusedError(
        "Protected stdin requires an explicit, single-use approval.",
      );
    }
    const retainedPersistence = capturedEntry?.expiryPersistence;
    this.assertPendingPersistenceCurrent(capturedEntry);
    return this.trackMutation(async () => {
      if (this.retired) {
        return { outcome: "not-found" };
      }
      const nowMs = Date.now();
      const localEntry = capturedEntry;
      let persistence: ExecApprovalMutationPersistence = this.options.persistence;
      if (localEntry?.record.terminalReason === "storage-corrupt") {
        const repaired = await this.persistStorageCorruptDeny(recordId, options.guard);
        return projectRepairedApprovalResolution(repaired, decision);
      }
      if (decision !== "deny" && !localEntry) {
        return { outcome: "not-found" };
      }
      if (
        decision === "allow-always" &&
        localEntry?.record.persistAllowAlways &&
        localEntry.record.resolvedAtMs === undefined
      ) {
        await localEntry.record.persistAllowAlways({
          assertCurrent: () => {
            this.assertNotRetired();
            options.guard?.assertCurrent();
            options.assertCurrent?.();
            if (
              localEntry.record.resolvedAtMs !== undefined ||
              this.pending.get(recordId) !== localEntry ||
              localEntry.record.expiresAtMs <= Date.now()
            ) {
              throw new ApprovalMutationRefusedError(
                "This approval is no longer available. Start a new turn to request approval again.",
              );
            }
          },
        });
      }

      const { standingGrantSpec, standingGrant } = prepareExecApprovalStandingGrant({
        decision,
        record: localEntry?.record,
        options: this.options,
        grantExpiresAtMs: options.grantExpiresAtMs,
      });
      let result: ResolveOperatorApprovalResult;
      let committedResolutionKey: string | undefined;
      try {
        persistence = retainedPersistence ?? captureExecApprovalMutationPersistence(persistence);
        const guard = createExecApprovalMutationGuard(
          () => this.assertNotRetired(),
          () => {
            if (retainedPersistence) {
              assertExecApprovalMutationPersistenceCurrent(retainedPersistence);
            }
            this.assertPendingPersistenceCurrent(localEntry);
            if (
              this.pending.get(recordId) !== localEntry ||
              (localEntry &&
                localEntry.record.expiresAtMs > nowMs &&
                localEntry.record.expiresAtMs <= Date.now())
            ) {
              throw new ApprovalMutationRefusedError(
                "This approval is no longer available. Start a new turn to request approval again.",
              );
            }
            assertExecApprovalStandingGrantCurrent(
              this.options,
              localEntry?.record,
              standingGrantSpec,
            );
          },
          options,
        );
        if (retainedPersistence) {
          guard.assertCurrent();
        }
        result = await runWithExecApprovalMutationPersistence(persistence, () =>
          resolveOperatorApproval({
            id: recordId,
            nowMs,
            decision,
            resolver,
            expectedKind: this.approvalKind,
            runtimeEpoch: persistence.runtimeEpoch,
            databaseOptions: persistence.databaseOptions,
            onCommitted: (key) => {
              committedResolutionKey = key;
            },
            guard,
            ...(standingGrant?.kind === "cron" ? { standingGrant } : {}),
            ...(standingGrant?.kind === "mcp-tool" ? { mcpToolGrant: standingGrant } : {}),
          }),
        );
      } catch (error) {
        const uncertain = await this.recoverUnknownVerdict(
          error,
          localEntry?.record,
          persistence,
          localResolutionSource,
          committedResolutionKey,
        );
        if (
          !uncertain &&
          !isExecApprovalMutationRefused(error) &&
          !this.retired &&
          this.pending.get(recordId) === localEntry &&
          (!localEntry || localEntry.record.expiresAtMs > Date.now())
        ) {
          this.settleLocalStorageFailure(recordId);
        }
        throw error;
      }

      if (this.pending.get(recordId) !== localEntry) {
        return result;
      }
      this.assertPendingPersistenceCurrent(localEntry);
      if (result.outcome === "resolved" && standingGrant?.kind === "placement" && localEntry) {
        const retain =
          this.options.retainPlacementStandingGrantAsync ??
          this.options.retainPlacementStandingGrant;
        await retain?.({
          ...standingGrant,
          approvalId: recordId,
          nowMs: result.record.resolvedAtMs ?? Date.now(),
        });
        this.assertPendingPersistenceCurrent(localEntry);
      }
      if (
        result.outcome === "resolved" &&
        localEntry &&
        options.operatorReview &&
        localResolutionSource === "operator"
      ) {
        if (options.operatorReview.note) {
          localEntry.record.decisionNote = options.operatorReview.note;
        }
        publishApprovalDecision(
          localEntry.record,
          decision,
          result.record.resolvedAtMs ?? nowMs,
          options.operatorReview.reviewerId,
        );
      }
      if (
        result.outcome === "resolved" ||
        result.outcome === "expired" ||
        result.outcome === "already-resolved"
      ) {
        this.settleLocalFromStore(
          result.record,
          undefined,
          localResolvedBy,
          result.outcome === "resolved" ? localResolutionSource : undefined,
        );
      } else if (result.outcome === "not-found" || result.outcome === "corrupt") {
        this.settleLocalStorageFailure(recordId);
      }
      return "record" in result && localEntry
        ? { ...result, liveRecord: localEntry.record }
        : result;
    }, recordId);
  }

  async forceDenyDetailed(
    recordId: string,
    reason: OperatorApprovalTerminalReason,
    resolver: OperatorApprovalResolver,
    status: "denied" | "expired" | "cancelled" = "denied",
    localDecision?: ExecApprovalDecision | null,
    requireDue = false,
    localResolvedBy: string | null = null,
    assertResolverCurrent?: () => void,
    callerGuard?: OperatorApprovalStoreGuard,
  ): Promise<ExecApprovalForceDenyResult<TPayload>> {
    if (this.retired) {
      return { outcome: "not-found" };
    }
    callerGuard?.assertCurrent();
    assertResolverCurrent?.();
    const capturedEntry = this.pending.get(recordId);
    const retainedPersistence = capturedEntry?.expiryPersistence;
    const capturedRecord = capturedEntry?.record;
    if (!this.retired && status === "cancelled" && capturedRecord) {
      capturedRecord.approvalAuthority = () => false;
    }
    this.assertPendingPersistenceCurrent(capturedEntry);
    return this.trackMutation(async () => {
      if (this.retired) {
        return { outcome: "not-found" };
      }
      let persistence: ExecApprovalMutationPersistence = this.options.persistence;
      const localRecord = capturedRecord;
      if (localRecord?.terminalReason === "storage-corrupt") {
        return this.persistStorageCorruptDeny(recordId, callerGuard);
      }

      let result: ForceDenyOperatorApprovalResult;
      try {
        persistence = retainedPersistence ?? captureExecApprovalMutationPersistence(persistence);
        const guard = createExecApprovalMutationGuard(
          () => this.assertNotRetired(),
          () => {
            if (retainedPersistence) {
              assertExecApprovalMutationPersistenceCurrent(retainedPersistence);
            }
            this.assertPendingPersistenceCurrent(capturedEntry);
            if (this.pending.get(recordId) !== capturedEntry) {
              throw new Error("approval binding changed before cancellation");
            }
          },
          { guard: callerGuard },
        );
        if (retainedPersistence) {
          guard.assertCurrent();
        }
        const deny = () =>
          forceDenyOperatorApproval({
            id: recordId,
            status,
            requireDue,
            reason,
            resolver,
            expectedKind: this.approvalKind,
            runtimeEpoch: persistence.runtimeEpoch,
            databaseOptions: persistence.databaseOptions,
            guard,
          });
        result = await runWithExecApprovalMutationPersistence(persistence, deny);
      } catch (error) {
        const uncertain = await this.recoverUnknownVerdict(error, localRecord, persistence);
        if (
          !uncertain &&
          !isExecApprovalMutationRefused(error) &&
          !this.retired &&
          this.pending.get(recordId)?.record === localRecord
        ) {
          this.settleLocalStorageFailure(recordId);
        }
        throw error;
      }
      if (this.pending.get(recordId)?.record !== localRecord) {
        return result;
      }
      this.assertPendingPersistenceCurrent(capturedEntry);
      if (result.outcome === "denied") {
        this.settleLocalFromStore(result.record, localDecision, localResolvedBy);
      } else if (result.outcome === "expired" || result.outcome === "already-terminal") {
        this.settleLocalFromStore(result.record, undefined, localResolvedBy);
      } else if (result.outcome === "not-found" || result.outcome === "corrupt") {
        this.settleLocalStorageFailure(recordId);
      }
      return "record" in result && localRecord ? { ...result, liveRecord: localRecord } : result;
    }, recordId);
  }

  private async recoverUnknownVerdict(
    error: unknown,
    localRecord: ExecApprovalRecord<TPayload> | undefined,
    persistence: ExecApprovalMutationPersistence,
    source: ExecApprovalResolutionSource = "operator",
    committedResolutionKey?: string,
  ): Promise<boolean> {
    if (isOperatorApprovalStoreOutcomeUnknown(error)) {
      this.retainUncertainVerdict(localRecord, {
        assertCurrent: () => assertExecApprovalMutationPersistenceCurrent(persistence),
        ...(source === "auto-review" ? { autoReview: { committedResolutionKey } } : {}),
      });
    }
    const record = await readUncertainExecApprovalVerdict(
      error,
      localRecord && this.pending.get(localRecord.id)?.record === localRecord
        ? localRecord
        : undefined,
      this.approvalKind,
      persistence,
    );
    if (record && this.pending.get(record.id)?.record === localRecord) {
      assertUncertainExecApprovalPersistenceCurrent(error, persistence);
      if (record.status === "pending" && localRecord) {
        this.clearUncommittedVerdict(localRecord);
      } else {
        this.settleLocalFromStore(record, undefined, record.resolver?.id ?? null);
      }
    }
    return record !== undefined;
  }

  async reconcileDurableLookup(
    initialLookup: ExecApprovalDurableLookup,
    localResolvedBy: string | null = null,
    authority?: ExecApprovalReadAuthority,
  ): Promise<OperatorApprovalRecord | null> {
    if (this.retired) {
      return null;
    }
    let lookup = initialLookup;
    const recordId = lookup.outcome === "found" ? lookup.record.id : lookup.id;
    authority?.assertCurrent();
    const waited = await this.waitForMutations(recordId);
    authority?.guard.assertCurrent();
    if (waited) {
      const refreshed = await getOperatorApprovalDetailed({
        id: recordId,
        nowMs: Date.now(),
        databaseOptions: this.options.persistence.databaseOptions,
        guard: authority?.guard,
      });
      authority?.guard.assertCurrent();
      lookup =
        refreshed.outcome === "found"
          ? refreshed
          : {
              outcome: refreshed.outcome === "corrupt" ? "corrupt" : "missing",
              id: recordId,
            };
    }
    if (this.retired) {
      return null;
    }
    const entry = this.pending.get(recordId);
    if (lookup.outcome !== "found") {
      if (entry) {
        this.settleLocalStorageFailure(recordId);
      }
      return null;
    }
    if (
      !entry ||
      lookup.record.kind !== this.approvalKind ||
      lookup.record.runtimeEpoch !== this.options.persistence.runtimeEpoch
    ) {
      return lookup.record;
    }
    if (lookup.record.status === "pending" && entry.record.terminalReason === "storage-corrupt") {
      const repaired = await this.trackMutation(() => {
        authority?.guard.assertCurrent();
        return this.persistStorageCorruptDeny(recordId, authority?.guard);
      }, recordId);
      return "record" in repaired ? repaired.record : null;
    }
    if (lookup.record.status !== "pending") {
      this.settleLocalFromStore(lookup.record, undefined, localResolvedBy);
    }
    return lookup.record;
  }

  private async persistStorageCorruptDeny(
    recordId: string,
    callerGuard?: OperatorApprovalStoreGuard,
  ): Promise<ExecApprovalForceDenyResult<TPayload>> {
    callerGuard?.assertCurrent();
    const localEntry = this.pending.get(recordId);
    if (!localEntry) {
      return { outcome: "not-found" };
    }
    const result = await forceDenyOperatorApproval({
      id: recordId,
      status: "denied",
      reason: "storage-corrupt",
      resolver: { kind: "system", id: "storage-error" },
      expectedKind: this.approvalKind,
      runtimeEpoch: this.runtimeEpoch,
      databaseOptions: this.options.persistence.databaseOptions,
      guard: createExecApprovalMutationGuard(
        () => this.assertNotRetired(),
        () => {
          if (this.pending.get(recordId) !== localEntry) {
            throw new Error("approval binding changed before repair");
          }
        },
        { guard: callerGuard },
      ),
    });
    if (result.outcome === "denied" || result.outcome === "expired") {
      this.emitLifecycle({ phase: "terminal", record: result.record });
    }
    return "record" in result ? { ...result, liveRecord: localEntry.record } : result;
  }

  async resolve(
    recordId: string,
    decision: ExecApprovalDecision,
    resolvedBy?: string | null,
    options: ExecApprovalResolveOptions = {},
  ): Promise<boolean> {
    const result = await this.resolveDetailed(
      recordId,
      decision,
      { kind: "runtime", id: resolvedBy ?? null },
      resolvedBy ?? null,
      "operator",
      options,
    );
    return result.outcome === "resolved";
  }

  async resolveAutoReview(
    recordId: string,
    resolvedBy?: string | null,
    assertCurrent?: () => void,
    guard?: OperatorApprovalStoreGuard,
  ): Promise<boolean> {
    const result = await this.resolveDetailed(
      recordId,
      "allow-once",
      { kind: "runtime", id: resolvedBy ?? null },
      resolvedBy ?? null,
      "auto-review",
      { assertCurrent, guard },
    );
    return result.outcome === "resolved";
  }

  async expire(recordId: string, resolvedBy?: string | null): Promise<boolean> {
    const noRoute = resolvedBy === "no-approval-route";
    const result = await this.forceDenyDetailed(
      recordId,
      noRoute ? "no-route" : "timeout",
      { kind: "system", id: resolvedBy ?? null },
      noRoute ? "denied" : "expired",
      noRoute ? null : undefined,
      false,
      resolvedBy ?? null,
    );
    return result.outcome === "denied";
  }

  prepareConsumeAllowOnce(
    recordId: string,
    consumerId = recordId,
    protectedStdinClaim?: symbol,
  ): ExecApprovalPreparedConsumption | null {
    const entry = this.pending.get(recordId);
    if (!entry || this.protectedStdinClaims.get(entry.record) !== protectedStdinClaim) {
      return null;
    }
    return prepareExecApprovalConsumption({
      id: recordId,
      record: entry.record,
      consumerId,
      kind: this.approvalKind,
      persistence: this.options.persistence,
      isBindingCurrent: () => this.canUseRetainedBinding() && this.pending.get(recordId) === entry,
      resolvedGraceAnchorMs: (nowMs) => this.resolvedGraceAnchorMs(entry, nowMs),
    });
  }

  async consumeAllowOnce(
    recordId: string,
    consumerId = recordId,
    protectedStdinClaim?: symbol,
  ): Promise<boolean> {
    const entry = this.pending.get(recordId);
    if (!this.canUseRetainedBinding() || !entry) {
      return false;
    }
    return this.trackMutation(async () => {
      const prepared = this.prepareConsumeAllowOnce(recordId, consumerId, protectedStdinClaim);
      if (!prepared) {
        return false;
      }
      const result = await consumeOperatorApprovalAllowOnce({
        ...prepared.input,
        databaseOptions: this.options.persistence.databaseOptions,
        assertCurrent: prepared.assertCurrent,
      }).catch((error: unknown) => {
        if (error instanceof ApprovalMutationRefusedError) {
          return null;
        }
        throw error;
      });
      if (!result || result.outcome !== "consumed" || this.pending.get(recordId) !== entry) {
        return false;
      }
      prepared.markCommitted(result.record);
      return true;
    }, recordId);
  }

  isPending(record: ExecApprovalRecord<TPayload>): boolean {
    const entry = this.pending.get(record.id);
    return (
      !this.retired &&
      entry !== undefined &&
      entry.record === record &&
      !entry.uncertainVerdict &&
      record.resolvedAtMs === undefined &&
      record.expiresAtMs > Date.now()
    );
  }

  isPendingDeliveryCurrent(record: ExecApprovalRecord<TPayload>): boolean {
    return (
      !this.retired &&
      this.pending.get(record.id)?.record === record &&
      record.resolvedAtMs === undefined &&
      record.expiresAtMs > Date.now()
    );
  }

  projectDecisionIfActive(
    recordId: string,
    decision: ExecApprovalDecision | null,
  ): ExecApprovalDecision | null {
    if (decision !== "allow-once" && decision !== "allow-always") {
      return decision;
    }
    const record = this.pending.get(recordId)?.record;
    if (!this.canUseRetainedBinding() || !record) {
      return null;
    }
    return decision;
  }
}
