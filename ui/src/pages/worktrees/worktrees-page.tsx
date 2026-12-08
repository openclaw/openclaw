import {
  action,
  createMemo,
  createOptimistic,
  Errored,
  For,
  latest,
  Loading,
  Show,
} from "solid-js";
import { titleForRoute } from "../../app-navigation.ts";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsEmpty,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { formatCompactMs, formatRelativeTimestamp } from "../../lib/format.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { pathDisplayName } from "../../lib/path-display.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  resolveSessionNavigationAgentId,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  normalizeDefaultMainSessionAliasForUi,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { sessionHubTabs, type SessionHubTab } from "../sessions/session-hub-tabs.ts";
import "../../styles/settings.css";
import "../../styles/hub-tabs.css";
import { WorktreeReferenceChoice } from "./reference-choice.tsx";
import { cleanupReason, WorktreesModel } from "./worktrees-model.ts";

const WORKTREES_DOCS_URL = "https://docs.openclaw.ai/concepts/managed-worktrees";

type Worktree = WorktreesModel["records"][number];

function rowActionLabel(record: Worktree) {
  if (record.removedAt) {
    return t("worktrees.restore");
  }
  return record.cleanup?.state === "preserved" ? t("worktrees.retryCleanup") : t("common.delete");
}

function CleanupNotice(props: { cleanup: NonNullable<Worktree["cleanup"]> }) {
  return (
    <>
      <SettingsStatus
        kind="warn"
        label={
          props.cleanup.state === "preserved"
            ? t("worktrees.cleanupStopped")
            : t("worktrees.willRetryAfter", { time: formatCompactMs(props.cleanup.nextAttemptAt) })
        }
      />
      <Show when={props.cleanup.state === "preserved"}>
        <span class="worktree-row__reason">{cleanupReason(props.cleanup.reason)}</span>
      </Show>
    </>
  );
}

export function WorktreesPage() {
  const context = useApplication();
  const { owner, view } = projectCallbackOwner(
    (notify) => new WorktreesModel(() => context, notify),
    (model) => model,
  );
  return <openclaw-worktrees-page>{renderWorktreesView(owner, view.read)}</openclaw-worktrees-page>;
}

export function renderWorktreesView(model: WorktreesModel, view: () => WorktreesModel) {
  model.gateway = useGatewayPage({
    getGateway: () => model.context.gateway,
    onIdentityChange: () => model.update({ records: [], listLoaded: false, error: null }),
    invalidateRequests: () => model.invalidateRequests(),
    ensureInitialData: () => void model.load(),
    onSnapshot: () => model.update(model.operatorAccess.canAdmin ? {} : { createOpen: false }),
  });

  const receipt = createMemo(() => view().listRead);
  const listRead = createMemo(() =>
    receipt().result.then(() => {
      if (!model.listLoaded && model.error) {
        throw new Error(model.error);
      }
    }),
  );
  const scope = createMemo(() => model.gateway.epoch);
  const pending = createMemo(() => {
    const epoch = scope();
    const [operation, setOperation] = createOptimistic<WorktreesModel["operation"]>(null);
    return { epoch, operation, setOperation };
  });
  const present = action(function* (
    captured: ReturnType<typeof pending>,
    operation: WorktreesModel["operation"],
    result: Promise<void>,
    retired: Promise<void>,
  ) {
    try {
      if (captured.epoch === model.gateway.readEpoch()) {
        captured.setOperation(operation);
      }
      yield Promise.race([result, retired]);
    } catch (error) {
      if (captured.epoch === model.gateway.readEpoch()) {
        model.update({ error: formatUiError(error) });
      }
    }
  });
  async function mutate(operation: WorktreesModel["operation"], task: () => Promise<void>) {
    const captured = pending();
    const retired = model.retired;
    const result = task();
    // Admission publishes synchronously before the optimistic presentation joins.
    await Promise.resolve();
    return present(captured, operation, result, retired);
  }
  const records = createMemo(() => view().records);
  const repositories = createMemo(
    () =>
      Array.from(new Set(records().map((record) => record.repoRoot)), (value) => ({
        value,
        label: pathDisplayName(value),
        description: value,
      })),
    { lazy: true },
  );
  const repoLabels = createMemo(() => {
    const paths = repositories().map(({ value }) => ({
      value,
      parts: value.split(/[\\/]+/u).filter(Boolean),
    }));
    return new Map(
      paths.map(({ value, parts }) => {
        for (let n = 1; n <= parts.length; n++) {
          const suffix = parts.slice(-n).join("/");
          if (
            !paths.some(
              (other) => other.value !== value && other.parts.slice(-n).join("/") === suffix,
            )
          ) {
            return [value, suffix] as const;
          }
        }
        return [value, value] as const;
      }),
    );
  });
  const canAdmin = createMemo(() => view().operatorAccess.canAdmin);
  const operation = createMemo(() => pending().operation() ?? view().operation);
  const busy = createMemo(() => operation() !== null || view().operationPending);

  const ownerSessions = createMemo(() => view().ownerSessions, { lazy: true });
  const fallbackAgentId = createMemo(() => resolveSessionNavigationAgentId(view().context), {
    lazy: true,
  });
  const mainKey = createMemo(
    () => {
      const { agents, gateway } = view().context;
      return resolveUiConfiguredMainKey({
        agentsList: agents.state.agentsList,
        hello: gateway.snapshot.hello,
      });
    },
    { lazy: true },
  );

  function SessionOwnerLink(props: { sessionKey: string }) {
    const row = createMemo(() =>
      ownerSessions().get(normalizeDefaultMainSessionAliasForUi(props.sessionKey)),
    );
    const face = createMemo(() => resolveSessionPreferredFace(row()));
    const target = createMemo(() =>
      sessionNavigationTarget({
        basePath: model.context.basePath,
        face: face(),
        fallbackAgentId: row()?.agentId ?? fallbackAgentId(),
        mainKey: mainKey(),
        sessionKey: props.sessionKey,
        row: row(),
        preferenceDerivedFace: true,
      }),
    );
    const resolvedTitle = createMemo(() => {
      const session = row();
      return session &&
        [session.label, session.displayName].some(
          (name) => name?.trim() && name.trim() !== session.key,
        )
        ? resolveSessionDisplayName(session.key, session)
        : undefined;
    });
    return (
      <a
        href={target().href}
        title={resolvedTitle()}
        onClick={(event) =>
          handleNavigationClick(event, () => model.context.navigate(face(), target().options))
        }
      >
        {resolvedTitle() ?? t("worktrees.ownerSession")}
      </a>
    );
  }

  return (
    <>
      <HubPageHeader<SessionHubTab>
        active="worktrees"
        title={
          <>
            {t("tabs.sessions")}
            {/* The hub keeps one visible title; the heading still names this section. */}
            <span class="sr-only"> – {titleForRoute("worktrees")}</span>
          </>
        }
        tabs={sessionHubTabs("worktrees", (tab) => model.context.navigate(tab))}
        docsUrl={WORKTREES_DOCS_URL}
        class="sessions-hub-header"
      />
      <SettingsWorkspace id="sessions-hub-panel">
        <SettingsPage wide>
          <Show when={!canAdmin()}>
            <InlineAlert tone="info" role="note">
              {t("worktrees.adminRequired")}
            </InlineAlert>
          </Show>
          <Show when={view().error}>
            <InlineAlert
              tone="danger"
              role="alert"
              action={
                <Show when={view().listLoaded && view().listFailed}>
                  <button
                    class="btn btn--sm"
                    disabled={!model.gateway.connected || busy()}
                    onClick={() => void model.load()}
                  >
                    {t("common.retry")}
                  </button>
                </Show>
              }
            >
              {view().error}
            </InlineAlert>
          </Show>
          <SettingsSection
            title={t("worktrees.title")}
            description={t("worktrees.subtitle")}
            actions={
              <>
                <button
                  class="btn btn--ghost"
                  title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                  disabled={!model.gateway.connected || !canAdmin() || busy()}
                  onClick={() => void mutate("gc", () => model.gc())}
                >
                  {operation() === "gc" ? t("common.loading") : t("worktrees.cleanNow")}
                </button>
                <button
                  class="btn primary"
                  title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                  aria-expanded={view().createOpen ? "true" : "false"}
                  disabled={!canAdmin() || operation() === "create"}
                  onClick={() => model.toggleCreate()}
                >
                  {t("worktrees.newWorktree")}
                </button>
              </>
            }
          >
            <Show when={view().createOpen}>
              <SettingsRow
                title={t("worktrees.repo")}
                control={
                  <WorktreeReferenceChoice
                    id="worktrees-create-repo"
                    label={t("worktrees.repo")}
                    value={view().createRepoRoot}
                    options={repositories()}
                    emptyLabel={t("worktrees.chooseRepository")}
                    customLabel={t("worktrees.customRepository")}
                    scope={scope()}
                    disabled={operation() === "create"}
                    onInput={(value) => model.setCreateRepository(value)}
                    onCommit={() => void model.loadCreateBranches()}
                  />
                }
              />
              <SettingsRow
                title={t("worktrees.name")}
                control={
                  <input
                    class="settings-input"
                    type="text"
                    aria-label={t("worktrees.name")}
                    disabled={operation() === "create"}
                    placeholder={t("worktrees.namePlaceholder")}
                    value={view().createName}
                    onInput={(event) => {
                      // The input already displays this draft; only Create needs to read it.
                      model.createName = event.currentTarget.value;
                    }}
                  />
                }
              />
              <SettingsRow
                title={t("worktrees.baseBranch")}
                control={
                  <>
                    <WorktreeReferenceChoice
                      id="worktrees-base-ref"
                      label={t("worktrees.baseBranch")}
                      value={view().createBaseRef}
                      options={view().createBranches.map((value) => ({ value, label: value }))}
                      emptyLabel={t("worktrees.baseBranchPlaceholder")}
                      customLabel={t("worktrees.customRef")}
                      scope={view().createRepoRoot}
                      disabled={operation() === "create"}
                      onInput={(createBaseRef) => model.update({ createBaseRef })}
                    />
                    {view().createBranchesRefreshing ? (
                      <span role="status">{t("common.refreshing")}</span>
                    ) : undefined}
                  </>
                }
              />
              <SettingsRow
                title={t("worktrees.newWorktree")}
                control={
                  <button
                    class="btn btn--sm"
                    disabled={!model.gateway.connected || busy() || !view().createRepoRoot.trim()}
                    onClick={() => void mutate("create", () => model.createWorktree())}
                  >
                    {operation() === "create" ? t("common.loading") : t("common.create")}
                  </button>
                }
              />
            </Show>
            <Errored
              fallback={(_error, reset) => (
                <button
                  class="btn"
                  onClick={() => {
                    void model.load();
                    reset();
                  }}
                >
                  {t("common.retry")}
                </button>
              )}
            >
              <Loading
                on={latest(scope)}
                fallback={<SettingsEmpty message={t("common.loading")} />}
              >
                {(latest(listRead), null)}
                <Show
                  when={records().length > 0}
                  fallback={<SettingsEmpty message={t("worktrees.empty")} />}
                >
                  <For each={records()} keyed={(record) => record.id}>
                    {(record) => (
                      <SettingsRow
                        title={
                          <span class="worktree-row__name worktree-row__line" title={record().name}>
                            <span>{record().name.slice(0, -10)}</span>
                            <span>{record().name.slice(-10)}</span>
                          </span>
                        }
                        description={
                          <>
                            <Show when={!record().removedAt && record().cleanup}>
                              {(cleanup) => <CleanupNotice cleanup={cleanup()} />}
                            </Show>
                            <details class="worktree-row__details">
                              <summary title={record().repoRoot}>
                                {repoLabels().get(record().repoRoot)}
                              </summary>
                              <span id={`worktree-repository-${record().id}`}>
                                {record().repoRoot}
                              </span>
                              <span class="worktrees-details worktree-row__line">
                                <span title={record().branch}>{record().branch}</span>
                                <span aria-hidden="true">·</span>
                                {/* A worktree without an owner shows no owner fact. */}
                                <Show
                                  when={record().ownerKind === "session" && record().ownerId}
                                  fallback={
                                    record().ownerKind === "workboard" ? (
                                      <>
                                        <span title={record().ownerId ?? ""}>
                                          {t("worktrees.ownerWorkboard")}
                                        </span>
                                        <span aria-hidden="true">·</span>
                                      </>
                                    ) : undefined
                                  }
                                >
                                  {(key) => (
                                    <>
                                      <SessionOwnerLink sessionKey={key()} />
                                      <span aria-hidden="true">·</span>
                                    </>
                                  )}
                                </Show>
                                <span class="worktrees-updated">
                                  {formatRelativeTimestamp(record().lastActiveAt)}
                                </span>
                              </span>
                            </details>
                          </>
                        }
                        control={
                          <>
                            <Show when={record().removedAt || !record().cleanup}>
                              <SettingsStatus
                                kind={record().removedAt ? "muted" : "ok"}
                                label={
                                  record().removedAt
                                    ? t("worktrees.restorable")
                                    : t("common.active")
                                }
                              />
                            </Show>
                            <button
                              class={[
                                "btn btn--sm",
                                {
                                  danger:
                                    !record().removedAt && record().cleanup?.state !== "preserved",
                                },
                              ]}
                              title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                              aria-label={`${rowActionLabel(record())}: ${record().name}`}
                              aria-describedby={`worktree-repository-${record().id}`}
                              disabled={!model.gateway.connected || !canAdmin() || busy()}
                              onClick={(event) => {
                                const trigger = event.currentTarget;
                                const epoch = model.gateway.readEpoch();
                                void (async () => {
                                  await mutate("row", () =>
                                    record().removedAt
                                      ? model.restore(record())
                                      : model.removeWorktree(record()),
                                  );
                                  // A confirmation cannot restore its disabled invoker. Restore it
                                  // after refresh only if this row remains and focus hasn't moved.
                                  if (
                                    epoch === model.gateway.readEpoch() &&
                                    trigger.isConnected &&
                                    document.activeElement === document.body
                                  ) {
                                    focusProgrammatically(trigger, { preventScroll: true });
                                  }
                                })();
                              }}
                            >
                              {rowActionLabel(record())}
                            </button>
                          </>
                        }
                      />
                    )}
                  </For>
                </Show>
              </Loading>
            </Errored>
          </SettingsSection>
        </SettingsPage>
      </SettingsWorkspace>
    </>
  );
}
