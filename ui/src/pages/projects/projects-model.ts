import {
  ErrorCodes,
  isGatewayProtocolResponseError,
  readMissingScopeError,
} from "@openclaw/gateway-client/browser";
import type {
  FsListDirResult,
  ProjectRecord,
  ProjectsAddResult,
  ProjectsListResult,
  ProjectsRegisterResult,
  ProjectsRenameParams,
  ProjectsRenameResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { showConfirmChoiceDialog, showConfirmDialog } from "../../components/confirm-dialog.ts";
import { showInputDialog } from "../../components/input-dialog.tsx";
import { t } from "../../i18n/index.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { projectsForGateway } from "../../lib/projects.ts";
import type { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { showToast } from "../../lib/toast.ts";
import { PlaceBrowserState } from "../new-session/place-browser-state.ts";
import { roleProjectsPatch } from "./project-access.ts";

registerSessionOrganizationEnglish();

type ProjectsOperation = "register" | "clone" | "rename" | "remove" | "access";

const byDisplayName = (left: ProjectRecord, right: ProjectRecord) =>
  left.displayName.localeCompare(right.displayName);

function withProjectName(records: ProjectRecord[], projectId: string, displayName: string) {
  return records.map((record) => (record.id === projectId ? { ...record, displayName } : record));
}

type ProjectWriteAction = "rename" | "remove" | "deleteCheckout";

type ProjectWrite = {
  project: ProjectRecord;
  action: ProjectWriteAction;
  send: (client: GatewayConnectionScope["client"]) => Promise<unknown>;
  saved: (record: ProjectRecord | undefined) => boolean;
  onFailed?: () => void;
};

const latestProjectWrites = new Map<string, ProjectWrite>();
const isLatestProjectWrite = (write: ProjectWrite) =>
  latestProjectWrites.get(write.project.id) === write;

const isProjectWriteRejection = (write: ProjectWrite, error: unknown) =>
  isGatewayProtocolResponseError(error) &&
  (write.action === "deleteCheckout" ||
    error.code === ErrorCodes.INVALID_REQUEST ||
    error.code === ErrorCodes.FORBIDDEN ||
    Boolean(readMissingScopeError(error)));

async function settleLostProjectWrite(
  client: GatewayConnectionScope["client"],
  write: ProjectWrite,
  lost: unknown,
) {
  const { projects } = await client.request<ProjectsListResult>("projects.list", {});
  const record = projects.find(
    (entry) => entry.id === write.project.id && entry.repoRoot === write.project.repoRoot,
  );
  if (!isLatestProjectWrite(write)) {
    return;
  }
  if (write.saved(record)) {
    if (write.action === "deleteCheckout") {
      showToast({
        severity: "error",
        message: t("projectsPage.actionErrors.checkoutUnchecked", {
          name: write.project.displayName,
        }),
        ...(write.project.repoRoot
          ? {
              description: t("projectsPage.actionErrors.checkoutUncheckedPath", {
                path: write.project.repoRoot,
              }),
            }
          : {}),
      });
    }
    return;
  }
  if (write.action === "deleteCheckout" || record?.displayName !== write.project.displayName) {
    throw lost;
  }
  await write.send(client);
}

function showProjectWriteError(project: ProjectRecord, action: ProjectWriteAction, error: unknown) {
  const response = isGatewayProtocolResponseError(error) ? error : undefined;
  let rejection: string | undefined;
  if (response && (response.code === ErrorCodes.FORBIDDEN || readMissingScopeError(response))) {
    rejection = t("projectsPage.actionErrors.adminRequired");
  } else if (response?.code === ErrorCodes.INVALID_REQUEST) {
    if (response.message.startsWith("unknown project id:")) {
      rejection = t("projectsPage.actionErrors.projectMissing");
    } else if (
      action === "deleteCheckout" &&
      response.message.startsWith("Project checkout is still referenced by ")
    ) {
      rejection = t("projectsPage.actionErrors.checkoutInUse");
    }
  }
  showToast({
    severity: "error",
    message: t(`projectsPage.actionErrors.${action}Rejected`, { name: project.displayName }),
    description: rejection ?? formatUiError(error),
  });
}

export class ProjectsModel {
  records: ProjectRecord[] = [];
  listLoaded = false;
  listRead: { result: Promise<void> } = { result: Promise.resolve() };
  listError: string | null = null;
  accessRecoveryError: string | null = null;
  operation: ProjectsOperation | null = null;
  selectedId: string | null = null;
  browserOpen = false;
  pendingAccess: { role: string; projectId: string; enabled: boolean } | null = null;
  pendingRename: ProjectsRenameParams | null = null;
  private readonly renameDrafts = new Map<string, string>();
  readonly browser: PlaceBrowserState;
  gateway!: ReturnType<typeof useGatewayPage>;
  private presentationLifetime = Promise.withResolvers<void>();
  private readonly listRequest = createPageRequest(() => this.update({}), {
    task: async (
      { scope, afterChange }: { scope: GatewayConnectionScope; afterChange: boolean },
      { signal },
    ) => {
      try {
        return await scope.client.request<ProjectsListResult>("projects.list", {}, { signal });
      } catch (error) {
        if (!afterChange || !this.listLoaded) {
          throw error;
        }
        return null;
      }
    },
    onComplete: (result) => {
      if (!result) {
        showToast({
          severity: "error",
          message: t("projectsPage.actionErrors.refreshFailed"),
          description: t("projectsPage.actionErrors.reloadList"),
        });
        return;
      }
      this.records = result.projects.toSorted(byDisplayName);
      this.listLoaded = true;
      if (this.selectedId && !this.records.some((project) => project.id === this.selectedId)) {
        this.selectedId = null;
      }
    },
    onError: (error) => {
      this.listError = formatUiError(error);
    },
  });

  constructor(
    private readonly getContext: () => ApplicationContext,
    private readonly publish: () => void,
  ) {
    this.browser = new PlaceBrowserState((path) => {
      const scope = this.gateway.capture();
      if (!scope || !this.browserOpen) {
        return Promise.reject(new Error(t("newSession.browserLoadFailed")));
      }
      return scope.client.request<FsListDirResult>("fs.listDir", path ? { path } : {});
    }, publish);
  }

  get context() {
    return this.getContext();
  }

  update(
    values: Partial<
      Pick<
        ProjectsModel,
        | "records"
        | "listLoaded"
        | "listError"
        | "accessRecoveryError"
        | "operation"
        | "selectedId"
        | "browserOpen"
        | "pendingAccess"
        | "pendingRename"
      >
    >,
  ) {
    Object.assign(this, values);
    this.publish();
  }

  invalidateRequests() {
    this.presentationLifetime.resolve();
    this.presentationLifetime = Promise.withResolvers<void>();
    this.listRequest.cancel();
    this.browser.reset();
    this.renameDrafts.clear();
    this.update({
      operation: null,
      pendingAccess: null,
      pendingRename: null,
      browserOpen: false,
      accessRecoveryError: null,
    });
  }

  get retired() {
    return this.presentationLifetime.promise;
  }

  get operatorAccess() {
    return readGatewayOperatorAccess(this.context.gateway.snapshot);
  }

  get displayedRecords(): ProjectRecord[] {
    const pending = this.pendingRename;
    return pending ? withProjectName(this.records, pending.projectId, pending.name) : this.records;
  }

  get selected(): ProjectRecord | undefined {
    return this.displayedRecords.find((project) => project.id === this.selectedId);
  }

  get canEditAccess(): boolean {
    return (
      this.operatorAccess.canAdmin &&
      this.context.runtimeConfig.canPatch !== false &&
      !this.context.config.current.readOnlyConfig
    );
  }

  get canClone(): boolean {
    return canCallGatewayMethod(this.context.gateway.snapshot, "projects.add", "operator.write");
  }

  async load({ afterChange = false } = {}) {
    const scope = this.gateway.capture();
    if (!scope || (this.listRequest.pending && !afterChange)) {
      return;
    }
    this.listError = null;
    if (!canCallGatewayMethod(this.context.gateway.snapshot, "projects.list", "operator.read")) {
      this.update({ records: [], listLoaded: true });
      return;
    }
    const pending = this.listRequest.run({ scope, afterChange });
    this.listRead = { result: Promise.race([pending, this.retired]) };
    this.publish();
    await pending;
  }

  select(projectId: string | null) {
    this.update({ selectedId: projectId, listError: null, accessRecoveryError: null });
  }

  private admit(operation: ProjectsOperation) {
    const scope = this.gateway.capture();
    if (!scope || !this.operatorAccess.canAdmin || this.operation !== null) {
      return null;
    }
    this.update({ operation, listError: null, accessRecoveryError: null });
    return scope;
  }

  private async settle(scope: GatewayConnectionScope, changed: boolean) {
    if (!this.gateway.isCurrent(scope)) {
      return;
    }
    this.update({
      operation: null,
      pendingAccess: null,
    });
    if (changed) {
      void projectsForGateway(this.context.gateway).refresh(true);
      await this.load({ afterChange: true });
    }
  }

  openBrowser() {
    if (!this.operatorAccess.canAdmin || this.operation !== null || !this.gateway.connected) {
      return;
    }
    const agents = this.context.agents.state.agentsList;
    const workspace = agents?.agents.find((agent) => agent.id === agents.defaultId)?.workspace;
    this.update({ browserOpen: true });
    void this.browser.navigate(workspace || undefined, "initial");
  }

  closeBrowser() {
    if (this.operation === "register") {
      return;
    }
    this.browser.reset();
    this.update({ browserOpen: false });
  }

  async registerFolder(path: string) {
    const scope = this.admit("register");
    if (!scope) {
      return;
    }
    this.browser.error = null;
    this.browser.readCompletion = null;
    try {
      const project = await scope.client.request<ProjectsRegisterResult>("projects.register", {
        path,
      });
      if (!this.gateway.isCurrent(scope)) {
        return;
      }
      this.browser.reset();
      this.update({ browserOpen: false, selectedId: project.id });
      await this.settle(scope, true);
    } catch (error) {
      if (this.gateway.isCurrent(scope)) {
        this.browser.error = formatUiError(error);
      }
      await this.settle(scope, false);
    }
  }

  private async run(
    operation: ProjectsOperation,
    task: (scope: GatewayConnectionScope) => Promise<boolean>,
  ) {
    const scope = this.admit(operation);
    if (!scope) {
      return;
    }
    let changed: boolean;
    try {
      changed = await task(scope);
    } catch {
      if (this.gateway.isCurrent(scope)) {
        showToast({
          severity: "error",
          message: t("projectsPage.actionErrors.dialogFailed"),
          description: t("projectsPage.actionErrors.reloadDialog"),
        });
      }
      changed = false;
    }
    await this.settle(scope, changed);
  }

  private failWrite(write: ProjectWrite, error: unknown) {
    if (!isLatestProjectWrite(write)) {
      return;
    }
    write.onFailed?.();
    showProjectWriteError(write.project, write.action, error);
  }

  private finishWriteAfterReconnect(write: ProjectWrite, lost: unknown) {
    const gateway = this.context.gateway;
    const queued = gateway.defer({
      key: `projects.${write.action}:${write.project.id}`,
      run: async (client) => {
        if (!isLatestProjectWrite(write)) {
          return;
        }
        try {
          await settleLostProjectWrite(client, write, lost);
        } catch (error) {
          if (gateway.snapshot.phase !== "connected" && !isProjectWriteRejection(write, error)) {
            this.finishWriteAfterReconnect(write, lost);
            return;
          }
          this.failWrite(write, error);
        }
        void projectsForGateway(gateway).refresh(true);
        await this.load({ afterChange: true });
      },
    });
    if (!queued) {
      this.failWrite(write, lost);
    }
  }

  private async write(scope: GatewayConnectionScope, write: ProjectWrite): Promise<boolean> {
    latestProjectWrites.set(write.project.id, write);
    try {
      await write.send(scope.client).catch((error: unknown) => {
        if (isProjectWriteRejection(write, error) || !this.gateway.isCurrent(scope)) {
          throw error;
        }
        return settleLostProjectWrite(scope.client, write, error);
      });
      return true;
    } catch (error) {
      if (this.gateway.isCurrent(scope)) {
        this.failWrite(write, error);
      } else if (!isProjectWriteRejection(write, error)) {
        this.finishWriteAfterReconnect(write, error);
      }
      return false;
    }
  }

  cloneFromGitHub() {
    return this.run("clone", async (scope) => {
      let cloned: ProjectsAddResult | undefined;
      await showInputDialog({
        title: t("projectsPage.cloneTitle"),
        label: t("projectsPage.cloneLabel"),
        submitLabel: t("projectsPage.cloneSubmit"),
        requireValue: true,
        gateway: this.context.gateway,
        canSubmit: () => this.gateway.isCurrent(scope),
        submit: async (gitUrl) => {
          try {
            cloned = await scope.client.request<ProjectsAddResult>("projects.add", { gitUrl });
            return null;
          } catch (error) {
            return formatUiError(error);
          }
        },
      });
      if (cloned && this.gateway.isCurrent(scope)) {
        this.update({ selectedId: cloned.id });
      }
      return Boolean(cloned);
    });
  }

  rename(project: ProjectRecord) {
    return this.run("rename", async (scope) => {
      const name = await showInputDialog({
        title: t("projectsPage.renameTitle"),
        label: t("projectsPage.renameLabel"),
        defaultValue: project.displayName,
        draftValue: this.renameDrafts.get(project.id),
        submitLabel: t("projectsPage.rename"),
        requireValue: true,
        requireChange: true,
        gateway: this.context.gateway,
        canSubmit: () => this.gateway.isCurrent(scope),
      });
      if (!this.gateway.isCurrent(scope)) {
        return false;
      }
      this.renameDrafts.delete(project.id);
      if (name === null) {
        return false;
      }
      const params = { projectId: project.id, name };
      this.update({ pendingRename: params });
      let displayName = name.trim();
      const renamed = await this.write(scope, {
        project,
        action: "rename",
        send: async (client) => {
          const receipt = await client.request<ProjectsRenameResult>("projects.rename", params);
          displayName = receipt.displayName;
        },
        saved: (record) => record?.displayName === displayName,
        onFailed: () => this.renameDrafts.set(project.id, name),
      });
      if (this.gateway.isCurrent(scope)) {
        this.update({
          pendingRename: null,
          ...(renamed
            ? {
                records: withProjectName(this.records, project.id, displayName).toSorted(
                  byDisplayName,
                ),
              }
            : {}),
        });
      }
      return renamed;
    });
  }

  remove(project: ProjectRecord) {
    return this.run("remove", async (scope) => {
      const title = t("projectsPage.removeTitle", { name: project.displayName });
      const choice =
        project.source === "cloned"
          ? await showConfirmChoiceDialog({
              title,
              message: t("projectsPage.removeClonedBody"),
              confirmLabel: t("projectsPage.remove"),
              alternativeLabel: t("projectsPage.removeDeleteCheckout"),
              danger: true,
            })
          : (await showConfirmDialog({
                title,
                message: t("projectsPage.removeBody"),
                confirmLabel: t("projectsPage.remove"),
                danger: true,
              }))
            ? "confirm"
            : null;
      if (!choice || !this.gateway.isCurrent(scope)) {
        return false;
      }
      const deleteCheckout = choice === "alternative";
      const removed = await this.write(scope, {
        project,
        action: deleteCheckout ? "deleteCheckout" : "remove",
        send: (client) =>
          client.request("projects.remove", {
            id: project.id,
            ...(deleteCheckout ? { deleteCheckout: true } : {}),
          }),
        saved: (record) => !record,
      });
      if (removed && this.gateway.isCurrent(scope) && this.selectedId === project.id) {
        this.update({ selectedId: null });
      }
      return removed;
    });
  }

  async setRoleAccess(role: string, project: ProjectRecord, enabled: boolean) {
    if (!this.canEditAccess) {
      return;
    }
    const scope = this.admit("access");
    if (!scope) {
      return;
    }
    const runtimeConfig = this.context.runtimeConfig;
    this.update({ pendingAccess: { role, projectId: project.id, enabled } });
    let notice: { message: string; description: string } | undefined;
    try {
      const patched = await runtimeConfig.patchFromSnapshot((config) => {
        const built = roleProjectsPatch(config, role, project.id, enabled);
        return "error" in built
          ? {
              error: t(
                built.error === "missing"
                  ? "projectsPage.accessRoleMissing"
                  : "projectsPage.accessAllProjects",
                { role },
              ),
            }
          : { options: { ...built.options, canDispatch: () => this.gateway.isCurrent(scope) } };
      });
      if (!patched && this.gateway.isCurrent(scope)) {
        const { configAutoSaveStatus, configRecoveryError, lastError } = runtimeConfig.state;
        if (configRecoveryError) {
          this.update({ accessRecoveryError: configRecoveryError });
        } else if (configAutoSaveStatus === "deferred") {
          notice = {
            message: t("projectsPage.actionErrors.accessDeferred", { role }),
            description: lastError || t("projectsPage.actionErrors.checkAccess"),
          };
        } else {
          const checkAccess = t("projectsPage.actionErrors.checkAccess");
          notice = {
            message: t("projectsPage.actionErrors.accessUnconfirmed", { role }),
            description:
              configAutoSaveStatus === "conflict"
                ? t("projectsPage.actionErrors.accessConflict")
                : [lastError, checkAccess].filter(Boolean).join(" "),
          };
        }
      }
    } catch (error) {
      notice = {
        message: t("projectsPage.actionErrors.accessUnconfirmed", { role }),
        description: [formatUiError(error), t("projectsPage.actionErrors.checkAccess")]
          .filter(Boolean)
          .join(" "),
      };
    }
    if (notice && this.gateway.isCurrent(scope)) {
      showToast({ severity: "error", ...notice });
    }
    await this.settle(scope, false);
  }
}
