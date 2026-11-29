import { sleepWithAbort } from "@openclaw/retry";
import type {
  WorktreeRecord,
  WorktreesBranchesResult,
  WorktreesGcResult,
  WorktreesListResult,
  WorktreesRemoveResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { t } from "../../i18n/index.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { requestCheckoutSnapshot } from "../../lib/checkout-snapshot.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import type { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { createManagedWorktree } from "../../lib/worktrees/create-worktree.ts";

registerSessionOrganizationEnglish();

export function cleanupReason(reason: string) {
  if (reason.startsWith("Checkout preserved: nested-repository;")) {
    return t("worktrees.nestedRepositoryReason");
  }
  if (reason.startsWith("Checkout preserved: repository-corrupt; repair the checkout,")) {
    return t("worktrees.damagedRepositoryReason");
  }
  if (reason.startsWith("Checkout preserved: permission-denied; repair the checkout,")) {
    return t("worktrees.permissionReason");
  }
  return reason;
}

/** Request admission stays synchronous while Solid projects this page's presentation. */
export class WorktreesModel {
  records: WorktreeRecord[] = [];
  listLoaded = false;
  listFailed = false;
  listRead: { result: Promise<void> } = { result: Promise.resolve() };
  private presentationLifetime = Promise.withResolvers<void>();
  error: string | null = null;
  operation: "row" | "create" | "gc" | null = null;
  private readonly restoringRepositories = new Set<string>();
  createOpen = false;
  createRepoRoot = "";
  createName = "";
  createBaseRef = "";
  createBranches: string[] = [];
  get createBranchesRefreshing() {
    return this.branchesRequest.pending;
  }
  gateway!: ReturnType<typeof useGatewayPage>;
  private readonly listRequest = createPageRequest(() => this.update({}), {
    task: (scope: GatewayConnectionScope, { signal }) =>
      scope.client.request<WorktreesListResult>("worktrees.list", {}, { signal }),
    onComplete: (result) => {
      this.records = result.worktrees.toSorted((a, b) => b.lastActiveAt - a.lastActiveAt);
      this.listLoaded = true;
    },
    onError: (error) => {
      this.listFailed = true;
      this.error = formatUiError(error);
    },
  });
  private readonly branchesRequest = createPageRequest(() => this.update({}), {
    task: ({ repoRoot }: { scope: GatewayConnectionScope; repoRoot: string }, { signal }) =>
      requestCheckoutSnapshot<WorktreesBranchesResult>(
        this.context.gateway,
        "worktrees.branches",
        { repoRoot },
        {
          signal,
          onSnapshot: (result) => {
            this.createBranches = result.branches.map((branch) => branch.name);
            this.publish();
          },
        },
      ),
    onComplete: () => {},
    onError: () => {},
  });

  constructor(
    private readonly getContext: () => ApplicationContext,
    private readonly publish: () => void,
  ) {}

  get context() {
    return this.getContext();
  }

  update(
    values: Partial<
      Pick<
        WorktreesModel,
        | "records"
        | "listLoaded"
        | "error"
        | "operation"
        | "createOpen"
        | "createRepoRoot"
        | "createName"
        | "createBaseRef"
        | "createBranches"
      >
    >,
  ) {
    // Replacing the error also replaces its failed-read provenance.
    if ("error" in values) {
      this.listFailed = false;
    }
    Object.assign(this, values);
    this.publish();
  }

  invalidateRequests() {
    // Gateway binding retires both reads before a replacement scope can publish.
    this.presentationLifetime.resolve();
    this.presentationLifetime = Promise.withResolvers<void>();
    this.listRequest.cancel();
    this.branchesRequest.cancel();
    this.restoringRepositories.clear();
    this.listFailed = false;
    this.update({ operation: null });
  }

  get retired() {
    return this.presentationLifetime.promise;
  }

  get loading() {
    return this.operation === "gc" || this.listRequest.pending;
  }

  get operationPending() {
    return this.loading || this.operation !== null || this.restoringRepositories.size > 0;
  }

  restoreBlocked(record: WorktreeRecord) {
    return (
      this.loading ||
      this.operation !== null ||
      this.restoringRepositories.has(record.repoFingerprint)
    );
  }

  get operatorAccess() {
    return readGatewayOperatorAccess(this.context.gateway.snapshot);
  }

  async load(options: { preserveError?: boolean } = {}) {
    const scope = this.gateway.capture();
    if (!scope || this.operation !== null || this.listRequest.pending) {
      return;
    }
    this.listFailed = false;
    if (!options.preserveError) {
      this.error = null;
    }
    const pending = this.listRequest.run(scope);
    this.listRead = { result: Promise.race([pending, this.retired]) };
    this.publish();
    await pending;
  }

  private async runOperation(
    scope: GatewayConnectionScope,
    action: () => Promise<unknown>,
    restoringRepository?: string,
  ) {
    this.update({ error: null });
    try {
      await action();
    } catch (error) {
      if (this.gateway.isCurrent(scope)) {
        this.update({ error: formatUiError(error) });
      }
    } finally {
      if (this.gateway.isCurrent(scope)) {
        if (restoringRepository) {
          this.restoringRepositories.delete(restoringRepository);
          // An earlier restore's inventory may predate this settlement.
          this.listRequest.cancel();
        }
        this.update({ operation: null });
        await this.load({ preserveError: true });
      }
    }
  }

  async removeWorktree(record: WorktreeRecord) {
    const scope = this.gateway.capture();
    if (!scope || !this.operatorAccess.canAdmin || this.operationPending) {
      return;
    }
    const preserved = record.cleanup?.state === "preserved" ? record.cleanup : undefined;
    const confirmRetry = (reason: string) =>
      showConfirmDialog({
        title: t("worktrees.retryCleanup"),
        message: t("worktrees.confirmRetryCleanup", { reason: cleanupReason(reason) }),
        details: record.path,
        confirmLabel: t("common.retry"),
        danger: true,
      });
    const confirmed = preserved
      ? await confirmRetry(preserved.reason)
      : await showConfirmDialog({
          title: t("worktrees.confirmDeleteCheckout"),
          message: t("worktrees.confirmDeleteBody"),
          details: record.path,
          confirmLabel: t("common.delete"),
          danger: true,
        });
    if (
      !confirmed ||
      !this.gateway.isCurrent(scope) ||
      !this.operatorAccess.canAdmin ||
      this.operationPending
    ) {
      return;
    }
    // Any retry belongs to the same Gateway epoch as the initial removal.
    this.update({ operation: "row" });
    await this.runOperation(scope, async () => {
      const result = await scope.client.request<WorktreesRemoveResult>("worktrees.remove", {
        id: record.id,
        ...(preserved ? { retryPreserved: true } : {}),
      });
      if (!this.gateway.isCurrent(scope) || result.removed) {
        return;
      }
      const retryPreserved = Boolean(result.preserved);
      const reason = result.preserved?.reason ?? result.snapshotError ?? "";
      if (preserved) {
        this.update({ error: reason || null });
        return;
      }
      const retry = retryPreserved
        ? await confirmRetry(reason)
        : await showConfirmDialog({
            title: t("worktrees.confirmForceDeleteTitle"),
            message: t("worktrees.confirmForceDelete", { error: reason }),
            details: record.path,
            confirmLabel: t("common.delete"),
            danger: true,
          });
      if (!this.gateway.isCurrent(scope) || !this.operatorAccess.canAdmin) {
        return;
      }
      if (!retry) {
        this.update({ error: reason || null });
        return;
      }
      const retried = await scope.client.request<WorktreesRemoveResult>("worktrees.remove", {
        id: record.id,
        ...(retryPreserved ? { retryPreserved: true } : { force: true }),
      });
      if (this.gateway.isCurrent(scope)) {
        this.update({ error: retried.preserved?.reason ?? retried.snapshotError ?? null });
      }
    });
  }

  async restore(record: WorktreeRecord) {
    const scope = this.gateway.capture();
    if (!scope || !this.operatorAccess.canAdmin || this.restoreBlocked(record)) {
      return;
    }
    this.restoringRepositories.add(record.repoFingerprint);
    await this.runOperation(
      scope,
      () => scope.client.request("worktrees.restore", { id: record.id }),
      record.repoFingerprint,
    );
  }

  async gc() {
    const scope = this.gateway.capture();
    if (!scope || !this.operatorAccess.canAdmin || this.operationPending) {
      return;
    }
    this.update({ operation: "gc" });
    await this.runOperation(scope, async () => {
      if (!this.gateway.isCurrent(scope)) {
        return;
      }
      let result = await scope.client.request<WorktreesGcResult>("worktrees.gc", {});
      const jobId = result.jobId;
      while (result.state === "queued" || result.state === "running") {
        if (!this.gateway.isCurrent(scope)) {
          return;
        }
        if (!jobId) {
          throw new Error(t("sessionsView.deletePreservedReasons.cleanup-failed"));
        }
        await sleepWithAbort(1_000);
        if (!this.gateway.isCurrent(scope)) {
          return;
        }
        result = await scope.client.request<WorktreesGcResult>("worktrees.gc", { jobId });
      }
      if (!this.gateway.isCurrent(scope)) {
        return;
      }
      if (result.state === "failed" || result.outcome === "partial") {
        throw new Error(
          result.error ||
            result.issues?.map((issue) => issue.reason).join("; ") ||
            t("sessionsView.deletePreservedReasons.cleanup-failed"),
        );
      }
    });
  }

  toggleCreate() {
    if (!this.operatorAccess.canAdmin || this.operation === "create") {
      return;
    }
    this.update({ createOpen: !this.createOpen });
    if (this.createOpen && !this.createRepoRoot) {
      const agents = this.context.agents.state.agentsList;
      const defaultAgent = agents?.agents.find((agent) => agent.id === agents.defaultId);
      this.update({ createRepoRoot: defaultAgent?.workspace ?? "" });
      void this.loadCreateBranches();
    }
  }

  setCreateRepository(repoRoot: string) {
    if (repoRoot.trim() !== this.createRepoRoot.trim()) {
      this.branchesRequest.cancel();
      this.update({ createRepoRoot: repoRoot, createBaseRef: "", createBranches: [] });
    } else {
      this.update({ createRepoRoot: repoRoot });
    }
  }

  async loadCreateBranches() {
    this.branchesRequest.cancel();
    const scope = this.gateway.capture();
    const repoRoot = this.createRepoRoot.trim();
    if (!scope || !repoRoot || !this.operatorAccess.canWrite) {
      this.update({ createBranches: [] });
      return;
    }
    await this.branchesRequest.run({ scope, repoRoot });
  }

  async createWorktree() {
    const scope = this.gateway.capture();
    const repoRoot = this.createRepoRoot.trim();
    if (!scope || !this.operatorAccess.canAdmin || !repoRoot || this.operationPending) {
      return;
    }
    this.update({ operation: "create" });
    await this.runOperation(scope, async () => {
      await createManagedWorktree(scope.client, {
        repoRoot,
        name: this.createName,
        baseRef: this.createBaseRef,
      });
      if (this.gateway.isCurrent(scope)) {
        this.update({ createOpen: false, createName: "" });
      }
    });
  }
}
